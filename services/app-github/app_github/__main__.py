"""The app-github process: reads score-results and shows each PR's band as a neutral check run. Health on 8080,
metrics on 9090.

    python -m app_github               # run
    python -m app_github healthcheck   # exit 0 if /healthz answers (for a local docker run)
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
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from prometheus_client import Counter, Histogram, start_http_server

from . import checks, comments, settings
from .github import GitHubApp, urllib_transport

MESSAGES = Counter("riffle_app_github_messages_total", "ScoreResult messages handled", ["tenant", "result"])
LATENCY = Histogram("riffle_app_github_latency_seconds", "Time to handle one message", ["result"],
                    buckets=(0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30))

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


def serve_health(port: int, ready: threading.Event, stopping: threading.Event):
    class H(BaseHTTPRequestHandler):
        def do_GET(self):
            ok = {"/healthz": not stopping.is_set(),
                  "/readyz": ready.is_set() and not stopping.is_set()}.get(self.path)
            if ok is None:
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


def make_callback(poster: checks.Poster):
    log = logging.getLogger("app_github")

    def callback(message):
        tenant = message.attributes.get("tenant_id", "unknown")
        t0, result = time.perf_counter(), "error"
        try:
            result = poster.handle(message.data)
            message.ack()
        except checks.Retry:
            result = "retry"
            message.nack()
        except Exception:  # noqa: BLE001  a bug or an unexpected answer: redeliver, then the dead-letter topic
            log.exception("check run not posted: redelivering",
                          extra={"delivery_id": message.attributes.get("delivery_id"), "tenant_id": tenant})
            message.nack()
        finally:
            MESSAGES.labels(tenant, result).inc()
            LATENCY.labels(result).observe(time.perf_counter() - t0)

    return callback


def github_from_env(env=os.environ) -> GitHubApp:
    return GitHubApp(env.get("GITHUB_APP_ID", ""), env.get("GITHUB_APP_PRIVATE_KEY", ""),
                     transport=urllib_transport(float(env.get("GITHUB_TIMEOUT_SECONDS", "15"))),
                     api_url=env.get("GITHUB_API_URL", "https://api.github.com"),
                     max_inline_wait=float(env.get("RATE_LIMIT_INLINE_WAIT_SECONDS", "10")))


def run():
    setup_logging()
    log = logging.getLogger("app_github")
    env = os.environ
    workers = int(env.get("WORKERS", "4"))

    ready, stopping = threading.Event(), threading.Event()
    serve_health(int(env.get("HEALTH_PORT", "8080")), ready, stopping)
    start_http_server(int(env.get("METRICS_PORT", "9090")))

    github = github_from_env(env)
    dashboard = env.get("DASHBOARD_URL") or None
    store = settings.from_env(env)
    commenter = comments.Commenter(github, store, dashboard) if store is not None else None
    if commenter is None:
        log.info("no database configured: PR comments are off")
    poster = checks.Poster(github, checks.validator(), commenter=commenter, dashboard_url=dashboard)

    from google.cloud import pubsub_v1
    from google.cloud.pubsub_v1.subscriber.scheduler import ThreadScheduler
    subscriber = pubsub_v1.SubscriberClient()
    path = subscriber.subscription_path(env["PUBSUB_PROJECT_ID"], env["SUBSCRIPTION_APP_SCORE_RESULTS"])
    future = subscriber.subscribe(
        path, make_callback(poster), flow_control=pubsub_v1.types.FlowControl(max_messages=workers),
        scheduler=ThreadScheduler(ThreadPoolExecutor(max_workers=workers, thread_name_prefix="check")))
    ready.set()
    log.info("consuming", extra={"subscription": path, "workers": workers})

    def shutdown(*_):
        stopping.set()
        future.cancel()     # stop pulling; messages in hand are finished, unacked ones are redelivered

    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)
    try:
        future.result()
    except Exception:  # noqa: BLE001  cancelled on shutdown, or the stream failed
        if not stopping.is_set():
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
    run()
