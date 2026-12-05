"""Send a fixture through the local stack (`make replay FIXTURE=...`, after `make up` and `make seed`).

    python3 infra/docker/local/replay.py fixtures/webhooks/pull_request.opened.json
    python3 infra/docker/local/replay.py fixtures/pr_features/pull_request.opened.json

A GitHub webhook (fixtures/webhooks/<event>.<action>.json) is signed with WEBHOOK_SECRET and POSTed to intake, as
GitHub would; then the messages intake published are pulled from the subscriptions of the consumers that do not run
locally (pr-miner, outcome-labeler, the app's worker) and printed.

A PrFeatures message (fixtures/pr_features/*.json) is what the pr-miner would publish: it is published to
pr-features with a new delivery id, and the scorer's ScoreResult is read back from score-results. With no model
in the local registry the result is unranked, `model_unavailable` (fail open); the tenant must exist (`make seed`).

Standard library only; reads WEBHOOK_SECRET, INTAKE_PORT, PUBSUB_EMULATOR_PORT and PUBSUB_PROJECT_ID from .env.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import json
import os
import sys
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
# Subscriptions whose consumer is not part of the local stack, so replay can read them without stealing messages.
UNCONSUMED = {"pr-events": "pr-miner-pr-events", "outcome-events": "outcome-labeler-outcome-events",
              "installation-events": "app-installation-events"}


def read_env(path: Path) -> dict[str, str]:
    env: dict[str, str] = {}
    if path.exists():
        for line in path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip().strip('"').strip("'")
    env.update(os.environ)
    return env


def call(url: str, body: bytes | dict, headers: dict | None = None) -> tuple[int, bytes]:
    data = body if isinstance(body, bytes) else json.dumps(body).encode()
    req = urllib.request.Request(url, data=data, method="POST",
                                 headers={"Content-Type": "application/json", **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()
    except urllib.error.URLError as e:
        sys.exit(f"cannot reach {url}: {e.reason}. Is the local stack up (make up)?")


class PubSub:
    def __init__(self, env: dict[str, str]):
        port = env.get("PUBSUB_EMULATOR_PORT", "8085")
        self.base = f"http://localhost:{port}/v1/projects/{env.get('PUBSUB_PROJECT_ID', 'riffle-local')}"

    def publish(self, topic: str, message: dict, attributes: dict, ordering_key: str) -> None:
        body = {"messages": [{"data": base64.b64encode(json.dumps(message).encode()).decode(),
                              "attributes": attributes, "orderingKey": ordering_key}]}
        status, out = call(f"{self.base}/topics/{topic}:publish", body)
        if status != 200:
            sys.exit(f"publish to {topic} failed: {status} {out.decode(errors='replace')}")

    def pull(self, subscription: str) -> list[dict]:
        status, out = call(f"{self.base}/subscriptions/{subscription}:pull",
                           {"maxMessages": 50, "returnImmediately": True})
        if status != 200:
            sys.exit(f"pull from {subscription} failed: {status} {out.decode(errors='replace')}")
        received = json.loads(out or b"{}").get("receivedMessages", [])
        if received:
            call(f"{self.base}/subscriptions/{subscription}:acknowledge", {"ackIds": [m["ackId"] for m in received]})
        return [{"attributes": m["message"].get("attributes", {}),
                 "data": json.loads(base64.b64decode(m["message"].get("data", "")) or b"null")} for m in received]


def replay_webhook(path: Path, env: dict[str, str], pubsub: PubSub) -> None:
    for sub in UNCONSUMED.values():     # start from empty queues, so what is printed is this delivery's
        pubsub.pull(sub)
    body = path.read_bytes()
    secret = env.get("WEBHOOK_SECRET", "local-webhook-secret").encode()
    signature = "sha256=" + hmac.new(secret, body, hashlib.sha256).hexdigest()
    delivery = f"replay-{uuid.uuid4()}"
    event = path.name.split(".")[0]
    url = f"http://localhost:{env.get('INTAKE_PORT', '8081')}/webhook"
    status, out = call(url, body, {"X-GitHub-Event": event, "X-GitHub-Delivery": delivery,
                                   "X-Hub-Signature-256": signature})
    print(f"POST {url}  event={event} delivery={delivery}\n  -> {status} {out.decode(errors='replace').strip()}")
    if status >= 300:
        sys.exit(1)
    time.sleep(0.5)
    for topic, sub in UNCONSUMED.items():
        for m in pubsub.pull(sub):
            print(f"\n{topic} (read from {sub}), attributes {json.dumps(m['attributes'])}:")
            print(json.dumps(m["data"], indent=2))


def replay_features(path: Path, pubsub: PubSub, wait: float) -> None:
    message = json.loads(path.read_text(encoding="utf-8"))
    message["delivery_id"] = f"replay-{uuid.uuid4()}"
    pubsub.pull("app-score-results")     # drop older results
    key = f"{message['tenant_id']}/{message['repo']}#{message['pr_number']}"
    pubsub.publish("pr-features", message, {"tenant_id": message["tenant_id"], "schema": "pr_features/1.0",
                                            "delivery_id": message["delivery_id"]}, key)
    print(f"published {path} to pr-features as delivery {message['delivery_id']}; waiting for the scorer...")
    deadline = time.monotonic() + wait
    while time.monotonic() < deadline:
        for m in pubsub.pull("app-score-results"):
            if m["data"] and m["data"].get("delivery_id") == message["delivery_id"]:
                print("\nscore-results (read from app-score-results):")
                print(json.dumps(m["data"], indent=2))
                return
        time.sleep(1)
    sys.exit(f"no ScoreResult within {wait:.0f}s. Check `make logs SERVICE=scorer`; the tenant must exist "
             "(`make seed`) and the scorer must be healthy (`make ps`).")


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("fixture", type=Path)
    p.add_argument("--env-file", type=Path, default=ROOT / ".env")
    p.add_argument("--wait", type=float, default=60, help="seconds to wait for the scorer's result")
    args = p.parse_args()
    fixture = args.fixture if args.fixture.is_absolute() else Path.cwd() / args.fixture
    if not fixture.exists():
        sys.exit(f"{args.fixture} does not exist; the fixtures are in fixtures/webhooks and fixtures/pr_features")
    env = read_env(args.env_file)
    pubsub = PubSub(env)
    if fixture.parent.name == "pr_features":
        replay_features(fixture, pubsub, args.wait)
    else:
        replay_webhook(fixture, env, pubsub)


if __name__ == "__main__":
    main()
