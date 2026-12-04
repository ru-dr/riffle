"""The outcome labeler process: reads outcome-events, writes mined_prs labels, health on 8080, metrics on 9090.

    python -m outcome_labeler                       # run
    python -m outcome_labeler settle <tenant_id>... # rewrite those tenants' unsettled PRs now

A message is acknowledged once its labels are stored, or when it breaks the contract (retrying cannot help). When
GitHub or Postgres cannot be reached it is not acknowledged, so Pub/Sub delivers it again and, after five tries, keeps
it on the dead-letter topic (infra/pubsub/topics.json). On SIGTERM it stops pulling and finishes what it holds.
"""
from __future__ import annotations

import json
import logging
import os
import signal
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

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


def contracts_dir() -> Path:
    if os.environ.get("CONTRACTS_DIR"):
        return Path(os.environ["CONTRACTS_DIR"])
    here = Path(__file__).resolve()
    for p in (here.parents[1] / "contracts", here.parents[3] / "contracts"):    # image, then repo checkout
        if (p / "outcome_event.schema.json").is_file():
            return p
    raise FileNotFoundError("contracts/ not found; set CONTRACTS_DIR")


def validator():
    import jsonschema
    schema = json.loads((contracts_dir() / "outcome_event.schema.json").read_text(encoding="utf-8"))
    return jsonschema.Draft202012Validator(schema, format_checker=jsonschema.Draft202012Validator.FORMAT_CHECKER)


def conninfo() -> str:
    from psycopg.conninfo import make_conninfo
    e = os.environ
    return make_conninfo(host=e.get("DB_HOST", "127.0.0.1"), port=e.get("DB_PORT", "5432"), user=e["DB_USER"],
                         dbname=e["DB_NAME"], password=e.get("DB_PASSWORD") or None,
                         sslmode=e.get("DB_SSLMODE", "disable"))


def labeler():
    from .github import AppTokens, Repo
    from .labeler import Labeler
    from .store import Db
    env = os.environ
    tokens = AppTokens(env["GITHUB_APP_ID"], env["GITHUB_APP_PRIVATE_KEY"])
    return Labeler(Db(conninfo()), lambda tenant, repo: Repo(repo, tokens.token(tenant)),
                   settle_seconds=float(env.get("SETTLE_SECONDS", "3600")))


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


class Handler:
    """One Pub/Sub message: check it against the contract, label, ack or nack. Kept apart from the client for
    tests."""

    def __init__(self, lab, check, metric=None):
        self.lab, self.check, self.metric = lab, check, metric
        self.log = logging.getLogger("outcome_labeler")

    def __call__(self, message) -> str:
        from .labeler import Invalid
        try:
            ev = json.loads(message.data)
            errors = sorted(self.check.iter_errors(ev), key=str)
            if errors:
                raise Invalid(errors[0].message)
        except (ValueError, Invalid) as e:
            self.log.error("invalid message dropped", extra={"error": str(e)[:300],
                                                             "attributes": dict(message.attributes or {})})
            message.ack()
            return self._count("invalid", "unknown")
        try:
            self.lab.handle(ev)
        except Exception as e:  # noqa: BLE001  GitHub or Postgres: delivered again
            self.log.warning("retry", extra={"delivery_id": ev["delivery_id"], "tenant_id": ev["tenant_id"],
                                             "kind": ev["kind"], "error": str(e)[:300]})
            message.nack()
            return self._count("retry", ev["kind"])
        message.ack()
        self.log.info("labelled", extra={"delivery_id": ev["delivery_id"], "tenant_id": ev["tenant_id"],
                                         "repo": ev["repo"], "kind": ev["kind"]})
        return self._count("ok", ev["kind"])

    def _count(self, result: str, kind: str) -> str:
        if self.metric is not None:
            self.metric.labels(kind=kind, result=result).inc()
        return result


def run():
    setup_logging()
    log = logging.getLogger("outcome_labeler")
    env = os.environ
    from google.cloud import pubsub_v1
    from prometheus_client import Counter, start_http_server

    ready, stopping = threading.Event(), threading.Event()
    serve_health(int(env.get("HEALTH_PORT", "8080")), ready, stopping)
    start_http_server(int(env.get("METRICS_PORT", "9090")))
    events = Counter("riffle_outcome_labeler_events_total", "Outcome events handled", ["kind", "result"])
    handler = Handler(labeler(), validator(), events)

    def callback(message):
        if stopping.is_set():
            message.nack()      # shutting down: another pod takes it
            return
        handler(message)

    subscriber = pubsub_v1.SubscriberClient()
    path = subscriber.subscription_path(env["PUBSUB_PROJECT_ID"], env["SUBSCRIPTION_OUTCOME_LABELER_OUTCOME_EVENTS"])
    # Few at a time: each one may read GitHub, and one repository's events are ordered anyway.
    future = subscriber.subscribe(path, callback, flow_control=pubsub_v1.types.FlowControl(
        max_messages=int(env.get("MAX_HELD_MESSAGES", "20")), max_lease_duration=900))
    ready.set()
    log.info("consuming", extra={"subscription": path})

    def shutdown(*_):
        stopping.set()

    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)
    while not stopping.wait(1.0):
        if future.done():
            log.error("subscriber stopped", exc_info=future.exception())
            break
    future.cancel()
    try:
        future.result(timeout=30)
    except Exception:  # noqa: BLE001  cancelled
        pass
    subscriber.close()
    log.info("stopped")
    if not stopping.is_set():
        sys.exit(1)


if __name__ == "__main__":
    if sys.argv[1:2] == ["settle"] and len(sys.argv) > 2:
        setup_logging()
        lab = labeler()
        for tenant in sys.argv[2:]:
            print(tenant, lab.settle(tenant))
    else:
        run()
