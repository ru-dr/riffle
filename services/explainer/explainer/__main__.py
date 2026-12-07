"""The explainer process: POST /explain and health on 8080, metrics on 9090 (ADR 0034, made on demand by ADR 0038).

    python -m explainer               # run
    python -m explainer healthcheck   # exit 0 if /healthz answers

The AI summary is on demand: the dashboard's "Ask AI" button calls POST /explain, and nothing else calls the LLM.
Off unless LLM_ENABLED=true and the provider is configured (LLM_PROVIDER=anthropic, the default: ANTHROPIC_API_KEY;
openai_compatible: LLM_BASE_URL); then each request is still refused unless the installation opted in
(tenants.ai_review).

The explainer-score-results subscription is still drained when SUBSCRIPTION_EXPLAINER_SCORE_RESULTS is set: every
message is acknowledged unread, so the subscription keeps no backlog until it is removed (ADR 0038).
"""
from __future__ import annotations

import json
import logging
import os
import re
import signal
import sys
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from prometheus_client import Counter, Histogram, start_http_server

from . import github, llm, store, worker

MESSAGES = Counter("riffle_explainer_messages_total", "ScoreResult messages acknowledged unread", ["result"])
REQUESTS = Counter("riffle_explainer_requests_total", "POST /explain requests", ["result"])
LATENCY = Histogram("riffle_explainer_latency_seconds", "Time to answer one POST /explain", ["result"],
                    buckets=(0.01, 0.1, 0.5, 1, 2.5, 5, 10, 20, 30, 60, 120, 180))
RESERVED = set(vars(logging.LogRecord("", 0, "", 0, "", None, None))) | {"message", "asctime"}
TENANT_ID = re.compile(r"^[1-9][0-9]{0,19}$")
MAX_BODY = 4096

# worker.explain's result -> HTTP status. A 200 carries the summary; the others carry {"error": result, "message"}.
STATUS = {"cached": 200, "summarised": 200, "disabled": 503, "not_opted_in": 403, "no_reasons": 404,
          "rate_limited": 429, "no_summary": 502}
TEXT = {
    "disabled": "The AI summary is not turned on for this Riffle deployment.",
    "not_opted_in": "The AI summary is off for this installation.",
    "no_reasons": "This score has no stored reasons to summarise.",
    "rate_limited": "Too many AI summaries for this installation in the last hour. Try again later.",
    "no_summary": "The model did not give a usable summary. Try again.",
    "bad_request": "Expected JSON {tenant_id, delivery_id, regenerate?}.",
    "error": "The explainer could not read or write the summary. Try again.",
}


class JsonFormatter(logging.Formatter):
    def format(self, r):
        o = {"time": self.formatTime(r, "%Y-%m-%dT%H:%M:%S"), "level": r.levelname.lower(), "logger": r.name,
             "msg": r.getMessage(), **{k: v for k, v in vars(r).items() if k not in RESERVED}}
        if r.exc_info:
            o["error"] = self.formatException(r.exc_info)
        return json.dumps(o, default=str)


def parse_request(body: bytes):
    """(tenant_id, delivery_id, regenerate) from a POST /explain body, or None when it is not one."""
    try:
        msg = json.loads(body)
    except ValueError:
        return None
    if not isinstance(msg, dict):
        return None
    tenant, delivery, regenerate = msg.get("tenant_id"), msg.get("delivery_id"), msg.get("regenerate", False)
    if not isinstance(tenant, str) or not TENANT_ID.match(tenant):
        return None
    if not isinstance(delivery, str) or not 0 < len(delivery) <= 200 or not isinstance(regenerate, bool):
        return None
    return tenant, delivery, regenerate


def _error(result: str) -> dict:
    return {"error": result, "message": TEXT[result]}


def answer(w: worker.Worker, body: bytes) -> tuple[int, dict, str]:
    """One POST /explain body to (status, JSON body, metric label)."""
    req = parse_request(body)
    if req is None:
        return 400, _error("bad_request"), "bad_request"
    tenant, delivery, regenerate = req
    try:
        out = w.explain(tenant, delivery, regenerate)
    except Exception:  # noqa: BLE001  Postgres down: the dashboard says so; never affects a score
        logging.getLogger("explainer").exception("explain failed",
                                                 extra={"tenant_id": tenant, "delivery_id": delivery})
        return 500, _error("error"), "error"
    if out.summary is not None:
        return 200, out.summary, out.result
    return STATUS[out.result], _error(out.result), out.result


def serve(port: int, w: worker.Worker, ready: threading.Event, stopping: threading.Event) -> ThreadingHTTPServer:
    """/healthz, /readyz and POST /explain, one thread per request. The caller waits for the answer: up to the LLM's
    timeout per model tried, plus GitHub."""
    class H(BaseHTTPRequestHandler):
        def _send(self, status: int, body: bytes, ctype: str = "text/plain"):
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path not in ("/healthz", "/readyz"):
                self._send(404, b"not found\n")
                return
            ok = not stopping.is_set() and (self.path == "/healthz" or ready.is_set())
            self._send(200 if ok else 503, b"ok\n" if ok else b"not ready\n")

        def do_POST(self):
            if self.path != "/explain":
                self._send(404, b"not found\n")
                return
            t0 = time.perf_counter()
            try:
                length = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                length = 0
            if 0 < length <= MAX_BODY:
                status, out, result = answer(w, self.rfile.read(length))
            else:
                status, out, result = 400, _error("bad_request"), "bad_request"
            REQUESTS.labels(result).inc()
            LATENCY.labels(result).observe(time.perf_counter() - t0)
            self._send(status, json.dumps(out).encode(), "application/json")

        def log_message(self, *a):
            pass

    srv = ThreadingHTTPServer(("", port), H)
    srv.daemon_threads = True
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def make_llm(env, log: logging.Logger):
    """The LLM client LLM_PROVIDER names, or None (with the reason logged) when it is not configured."""
    provider = env.get("LLM_PROVIDER", "anthropic").strip().lower() or "anthropic"
    timeout = float(env.get("LLM_TIMEOUT_SECONDS", "30"))
    if provider == "anthropic":
        if not env.get("ANTHROPIC_API_KEY"):
            log.info("LLM off (LLM_PROVIDER=anthropic and ANTHROPIC_API_KEY is empty): POST /explain answers 503")
            return None
        return llm.Claude(model=env.get("LLM_MODEL", llm.DEFAULT_MODEL), timeout=timeout)
    if provider == "openai_compatible":
        base = env.get("LLM_BASE_URL", "").strip()
        if not base:
            log.info("LLM off (LLM_PROVIDER=openai_compatible and LLM_BASE_URL is empty): POST /explain answers 503")
            return None
        models = [env.get("LLM_MODEL", "").strip() or llm.DEFAULT_OPENAI_COMPATIBLE_MODEL]
        models += [m.strip() for m in env.get("LLM_FALLBACK_MODELS", "").split(",") if m.strip()]
        return llm.OpenAICompatible(base, models, api_key=env.get("LLM_API_KEY", "").strip(), timeout=timeout)
    log.error("LLM off: unknown LLM_PROVIDER %r (anthropic or openai_compatible)", provider)
    return None


def build_worker(env=os.environ) -> worker.Worker:
    log = logging.getLogger("explainer")
    if env.get("LLM_ENABLED", "false").lower() != "true":
        log.info("LLM off (LLM_ENABLED is not true): POST /explain answers 503")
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
        github=gh, enabled=True, limit=worker.HourlyLimit(int(env.get("LLM_MAX_CALLS_PER_HOUR", "60"))),
        own_timeout=float(env.get("LLM_TIMEOUT_SECONDS", "30")))


def drain(message):
    """Acknowledge a ScoreResult unread: the summary is made on demand now (ADR 0038), not per score."""
    message.ack()
    MESSAGES.labels("ignored").inc()


def run():
    h = logging.StreamHandler(sys.stdout)
    h.setFormatter(JsonFormatter())
    logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"), handlers=[h], force=True)
    log = logging.getLogger("explainer")
    env = os.environ
    ready, stopping = threading.Event(), threading.Event()
    w = build_worker(env)
    srv = serve(int(env.get("HEALTH_PORT", "8080")), w, ready, stopping)
    start_http_server(int(env.get("METRICS_PORT", "9090")))

    future, subscriber = None, None
    if env.get("SUBSCRIPTION_EXPLAINER_SCORE_RESULTS") and env.get("PUBSUB_PROJECT_ID"):
        from google.cloud import pubsub_v1
        subscriber = pubsub_v1.SubscriberClient()
        path = subscriber.subscription_path(env["PUBSUB_PROJECT_ID"], env["SUBSCRIPTION_EXPLAINER_SCORE_RESULTS"])
        future = subscriber.subscribe(path, drain, flow_control=pubsub_v1.types.FlowControl(max_messages=100))
        log.info("acknowledging score-results unread (the summary is on demand)", extra={"subscription": path})
    ready.set()
    log.info("serving POST /explain", extra={"port": srv.server_address[1], "llm": w.enabled})

    def shutdown(*_):
        stopping.set()
        if future is not None:
            future.cancel()

    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)
    try:
        if future is not None:
            future.result()
        stopping.wait()
    except Exception:  # noqa: BLE001
        if not stopping.is_set():
            log.exception("subscriber stopped")
            sys.exit(1)
    finally:
        if subscriber is not None:
            subscriber.close()
        srv.shutdown()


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
