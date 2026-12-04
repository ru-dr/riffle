"""The explainer process: the Pub/Sub consumer of score-results, health on 8080 and metrics on 9090.

    python -m explainer               # run
    python -m explainer healthcheck   # exit 0 if /healthz answers

Off unless LLM_ENABLED=true and the provider is configured (LLM_PROVIDER=anthropic, the default: ANTHROPIC_API_KEY;
openai_compatible: LLM_BASE_URL); then each message is still skipped unless the installation opted in
(tenants.ai_review). Off, it acknowledges every message and writes nothing.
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

from . import github, llm, store, worker

MESSAGES = Counter("riffle_explainer_messages_total", "ScoreResult messages handled", ["result"])
LATENCY = Histogram("riffle_explainer_latency_seconds", "Time to handle one message", ["result"],
                    buckets=(0.01, 0.1, 0.5, 1, 2.5, 5, 10, 20, 30, 60))
RESERVED = set(vars(logging.LogRecord("", 0, "", 0, "", None, None))) | {"message", "asctime"}


class JsonFormatter(logging.Formatter):
    def format(self, r):
        o = {"time": self.formatTime(r, "%Y-%m-%dT%H:%M:%S"), "level": r.levelname.lower(), "logger": r.name,
             "msg": r.getMessage(), **{k: v for k, v in vars(r).items() if k not in RESERVED}}
        if r.exc_info:
            o["error"] = self.formatException(r.exc_info)
        return json.dumps(o, default=str)


def serve_health(port: int, ready: threading.Event, stopping: threading.Event):
    class H(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path not in ("/healthz", "/readyz"):
                self.send_response(404)
                self.end_headers()
                return
            ok = not stopping.is_set() and (self.path == "/healthz" or ready.is_set())
            self.send_response(200 if ok else 503)
            self.end_headers()
            self.wfile.write(b"ok\n" if ok else b"not ready\n")

        def log_message(self, *a):
            pass

    srv = ThreadingHTTPServer(("", port), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()


def make_llm(env, log: logging.Logger):
    """The LLM client LLM_PROVIDER names, or None (with the reason logged) when it is not configured."""
    provider = env.get("LLM_PROVIDER", "anthropic").strip().lower() or "anthropic"
    timeout = float(env.get("LLM_TIMEOUT_SECONDS", "30"))
    if provider == "anthropic":
        if not env.get("ANTHROPIC_API_KEY"):
            log.info("LLM off (LLM_PROVIDER=anthropic and ANTHROPIC_API_KEY is empty): messages are acknowledged only")
            return None
        return llm.Claude(model=env.get("LLM_MODEL", llm.DEFAULT_MODEL), timeout=timeout)
    if provider == "openai_compatible":
        base = env.get("LLM_BASE_URL", "").strip()
        if not base:
            log.info("LLM off (LLM_PROVIDER=openai_compatible and LLM_BASE_URL is empty): messages are acknowledged only")
            return None
        models = [env.get("LLM_MODEL", "").strip() or llm.DEFAULT_OPENAI_COMPATIBLE_MODEL]
        models += [m.strip() for m in env.get("LLM_FALLBACK_MODELS", "").split(",") if m.strip()]
        return llm.OpenAICompatible(base, models, api_key=env.get("LLM_API_KEY", "").strip(), timeout=timeout)
    log.error("LLM off: unknown LLM_PROVIDER %r (anthropic or openai_compatible)", provider)
    return None


def build_worker(env=os.environ) -> worker.Worker:
    log = logging.getLogger("explainer")
    if env.get("LLM_ENABLED", "false").lower() != "true":
        log.info("LLM off (LLM_ENABLED is not true): messages are acknowledged only")
        return worker.Worker(store=None, llm=None, enabled=False)
    client = make_llm(env, log)
    if client is None:
        return worker.Worker(store=None, llm=None, enabled=False)
    gh = None
    if env.get("GITHUB_APP_ID") and env.get("GITHUB_APP_PRIVATE_KEY"):
        gh = github.GitHubApp(env["GITHUB_APP_ID"], env["GITHUB_APP_PRIVATE_KEY"])
    else:
        log.info("no GitHub App key: summaries use the reasons only, without the PR's title and diff")
    return worker.Worker(
        store=store.from_env(), llm=client,
        github=gh, enabled=True, limit=worker.HourlyLimit(int(env.get("LLM_MAX_CALLS_PER_HOUR", "60"))))


def make_callback(w: worker.Worker):
    log = logging.getLogger("explainer")

    def callback(message):
        t0, result = time.perf_counter(), "error"
        try:
            result = w.handle(message.data, message.delivery_attempt)
            message.ack()
        except worker.Retry:
            result = "retry"
            message.nack()
        except Exception:  # noqa: BLE001  Postgres down: try again later; never affects a score
            log.exception("not handled: redelivering", extra={"delivery_id": message.attributes.get("delivery_id")})
            message.nack()
        finally:
            MESSAGES.labels(result).inc()
            LATENCY.labels(result).observe(time.perf_counter() - t0)

    return callback


def run():
    h = logging.StreamHandler(sys.stdout)
    h.setFormatter(JsonFormatter())
    logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"), handlers=[h], force=True)
    log = logging.getLogger("explainer")
    env = os.environ
    ready, stopping = threading.Event(), threading.Event()
    serve_health(int(env.get("HEALTH_PORT", "8080")), ready, stopping)
    start_http_server(int(env.get("METRICS_PORT", "9090")))
    w = build_worker(env)
    workers = int(env.get("WORKERS", "4"))

    from google.cloud import pubsub_v1
    from google.cloud.pubsub_v1.subscriber.scheduler import ThreadScheduler
    subscriber = pubsub_v1.SubscriberClient()
    path = subscriber.subscription_path(env["PUBSUB_PROJECT_ID"], env["SUBSCRIPTION_EXPLAINER_SCORE_RESULTS"])
    future = subscriber.subscribe(
        path, make_callback(w), flow_control=pubsub_v1.types.FlowControl(max_messages=workers),
        scheduler=ThreadScheduler(ThreadPoolExecutor(max_workers=workers, thread_name_prefix="explain")))
    ready.set()
    log.info("consuming", extra={"subscription": path, "workers": workers, "llm": w.enabled})

    def shutdown(*_):
        stopping.set()
        future.cancel()

    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)
    try:
        future.result()
    except Exception:  # noqa: BLE001
        if not stopping.is_set():
            log.exception("subscriber stopped")
            sys.exit(1)
    finally:
        subscriber.close()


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
