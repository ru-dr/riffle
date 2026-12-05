"""The pr-miner process: the Pub/Sub consumer of pr-events, health on 8080 and metrics on 9090.

    python -m pr_miner               # run
    python -m pr_miner healthcheck   # exit 0 if /healthz answers (for a local docker run)
    python -m pr_miner backfill      # one pass of the history backfill (pr_miner/backfill.py, ADR 0040)

Mining one PR is git work that takes seconds to minutes, so few messages are handled at once (WORKERS, default 2);
KEDA adds pods on the subscription's backlog. Fair shares: at most TENANT_MAX_IN_FLIGHT messages of one tenant at
once; a tenant over its share has the message nacked and redelivered after the subscription's backoff.
"""
from __future__ import annotations

import json
import logging
import os
import signal
import sys
import threading
import time
import urllib.request
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from prometheus_client import Counter, Histogram, start_http_server

from . import history, mining
from .github_app import GitHubApp
from .workspace import Workspace

MESSAGES = Counter("riffle_pr_miner_messages_total", "PrEvent messages handled", ["tenant", "result"])
LATENCY = Histogram("riffle_pr_miner_latency_seconds", "Time to handle one message", ["result"],
                    buckets=(0.1, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600, 1800))
SKIPPED_FAIR_SHARE = Counter("riffle_pr_miner_fair_share_deferred_total", "Messages deferred: tenant over its share",
                             ["tenant"])

RESERVED = set(vars(logging.LogRecord("", 0, "", 0, "", None, None))) | {"message", "asctime"}


class JsonFormatter(logging.Formatter):
    def format(self, r):
        o = {"time": self.formatTime(r, "%Y-%m-%dT%H:%M:%S"), "level": r.levelname.lower(), "logger": r.name,
             "msg": r.getMessage(), **{k: v for k, v in vars(r).items() if k not in RESERVED}}
        if r.exc_info:
            o["error"] = self.formatException(r.exc_info)
        return json.dumps(o, default=str)


def setup_logging():
    h = logging.StreamHandler(sys.stdout)
    h.setFormatter(JsonFormatter())
    logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"), handlers=[h], force=True)


class Health:
    def __init__(self):
        self.consuming, self.stopping = threading.Event(), threading.Event()

    def serve(self, port: int):
        health = self

        class H(BaseHTTPRequestHandler):
            def do_GET(self):
                if self.path == "/healthz":
                    ok = not health.stopping.is_set()
                elif self.path == "/readyz":
                    ok = health.consuming.is_set() and not health.stopping.is_set()
                else:
                    self.send_response(404)
                    self.end_headers()
                    return
                self.send_response(200 if ok else 503)
                self.end_headers()
                self.wfile.write(b"ok\n" if ok else b"not ready\n")

            def log_message(self, *a):
                pass

        srv = ThreadingHTTPServer(("", port), H)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        return srv


class Publisher:
    """Publishes PrFeatures to TOPIC_PR_FEATURES (riffle-platform-settings), ordered per PR."""

    def __init__(self, project: str, topic: str):
        from google.cloud import pubsub_v1
        self.client = pubsub_v1.PublisherClient(
            publisher_options=pubsub_v1.types.PublisherOptions(enable_message_ordering=True))
        self.path = self.client.topic_path(project, topic)

    def publish(self, message: dict, attributes: dict):
        attrs = dict(attributes)
        key = attrs.pop("ordering_key", "")
        return self.client.publish(self.path, json.dumps(message).encode(), ordering_key=key, **attrs)

    def resume(self, ordering_key: str):
        self.client.resume_publish(self.path, ordering_key)


class FairShare:
    def __init__(self, per_tenant: int):
        self.per_tenant, self.lock, self.busy = per_tenant, threading.Lock(), defaultdict(int)

    def try_acquire(self, tenant: str) -> bool:
        with self.lock:
            if self.busy[tenant] >= self.per_tenant:
                return False
            self.busy[tenant] += 1
            return True

    def release(self, tenant: str):
        with self.lock:
            self.busy[tenant] -= 1
            if self.busy[tenant] <= 0:
                del self.busy[tenant]


def make_callback(miner: mining.Miner, fair: FairShare):
    log = logging.getLogger("pr_miner")

    def callback(message):
        tenant = message.attributes.get("tenant_id", "unknown")
        if not fair.try_acquire(tenant):
            SKIPPED_FAIR_SHARE.labels(tenant).inc()
            message.nack()
            return
        t0, result = time.perf_counter(), "error"
        try:
            result = miner.handle(message.data, message.delivery_attempt)
            message.ack()
        except mining.Retry:
            result = "retry"
            message.nack()
        except Exception:  # noqa: BLE001  Pub/Sub down: not done, redeliver
            log.exception("not published: redelivering",
                          extra={"delivery_id": message.attributes.get("delivery_id"), "tenant_id": tenant})
            message.nack()
        finally:
            fair.release(tenant)
            MESSAGES.labels(tenant, result).inc()
            LATENCY.labels(result).observe(time.perf_counter() - t0)

    return callback


def load_library():
    """The repo miner's library (pipelines/ingestion/repo_miner, on PYTHONPATH in the image). Its .env loading and
    API cache are for operators' PCs, not a service."""
    os.environ.setdefault("RIFFLE_NO_DOTENV", "1")
    os.environ.setdefault("RIFFLE_NO_AUTO_UPDATE", "1")
    os.environ.setdefault("RIFFLE_NO_DOCTOR", "1")
    import config  # noqa: PLC0415
    import library  # noqa: PLC0415

    def settings():
        st = config.Settings()
        st.github_token, st.github_tokens = None, ()     # only the installation token, passed per call
        st.workers = int(os.environ.get("MINER_GIT_WORKERS", "2"))
        return st
    return library, settings


def run():
    setup_logging()
    log = logging.getLogger("pr_miner")
    env = os.environ
    workers = int(env.get("WORKERS", "2"))
    stop = threading.Event()

    health = Health()
    health.serve(int(env.get("HEALTH_PORT", "8080")))
    start_http_server(int(env.get("METRICS_PORT", "9090")))

    library, settings = load_library()
    project = env["PUBSUB_PROJECT_ID"]
    miner = mining.Miner(
        app=GitHubApp(env.get("GITHUB_APP_ID", ""), env.get("GITHUB_APP_PRIVATE_KEY", "")),
        workspace=Workspace(env.get("CACHE_DIR", "/tmp/pr-miner")),
        publisher=Publisher(project, env["TOPIC_PR_FEATURES"]),
        contracts=mining.Contracts(), library=library, settings_factory=settings,
        open_pr_limit=int(env.get("OPEN_PR_LIMIT", "200")),
        history_store=history.from_env(env))

    from google.cloud import pubsub_v1
    from google.cloud.pubsub_v1.subscriber.scheduler import ThreadScheduler
    subscriber = pubsub_v1.SubscriberClient()
    path = subscriber.subscription_path(project, env["SUBSCRIPTION_PR_MINER_PR_EVENTS"])
    future = subscriber.subscribe(
        path, make_callback(miner, FairShare(int(env.get("TENANT_MAX_IN_FLIGHT", "1")))),
        flow_control=pubsub_v1.types.FlowControl(max_messages=workers),
        scheduler=ThreadScheduler(ThreadPoolExecutor(max_workers=workers, thread_name_prefix="mine")))
    health.consuming.set()
    log.info("consuming", extra={"subscription": path, "workers": workers})

    def shutdown(*_):
        health.stopping.set()
        stop.set()
        future.cancel()     # stop pulling; messages in hand are finished, unacked ones are redelivered

    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)
    try:
        future.result()
    except Exception:  # noqa: BLE001  cancelled on shutdown, or the stream failed
        if not stop.is_set():
            log.exception("subscriber stopped")
            sys.exit(1)
    finally:
        subscriber.close()
    log.info("stopped")


def healthcheck() -> int:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{os.environ.get('HEALTH_PORT', '8080')}/healthz", timeout=3):
            return 0
    except Exception:  # noqa: BLE001
        return 1


if __name__ == "__main__":
    if sys.argv[1:] == ["healthcheck"]:
        sys.exit(healthcheck())
    if sys.argv[1:] == ["backfill"]:
        from .backfill import run as backfill
        sys.exit(backfill())
    run()
