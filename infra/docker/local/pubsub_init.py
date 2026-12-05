"""Create every topic and subscription of infra/pubsub/topics.json on the Pub/Sub emulator.

    PUBSUB_EMULATOR_HOST=localhost:8085 PUBSUB_PROJECT_ID=riffle-local python pubsub_init.py infra/pubsub/topics.json

Names are the bare ones from the file (pr-events, scorer-pr-features); in GCP Terraform prefixes them with the
environment. Dead-letter topics are left out: the emulator does not redeliver to them. Standard library only, and
safe to re-run (an existing topic or subscription is kept).
"""
import json
import os
import sys
import time
import urllib.error
import urllib.request


def put(url: str, body: dict) -> str:
    req = urllib.request.Request(url, data=json.dumps(body).encode(), method="PUT",
                                 headers={"Content-Type": "application/json"})
    for attempt in range(5):     # the emulator's first answers can take seconds while its JVM warms up
        try:
            with urllib.request.urlopen(req, timeout=30):
                return "created"
        except urllib.error.HTTPError as e:
            if e.code == 409:
                return "exists"
            raise SystemExit(f"{url}: {e.code} {e.read().decode(errors='replace')}")
        except (TimeoutError, urllib.error.URLError) as e:
            print(f"{url}: {e}; retrying")
            time.sleep(2 * (attempt + 1))
    raise SystemExit(f"{url}: the emulator did not answer")


def main() -> None:
    host = os.environ["PUBSUB_EMULATOR_HOST"]
    project = os.environ.get("PUBSUB_PROJECT_ID", "riffle-local")
    spec = json.load(open(sys.argv[1] if len(sys.argv) > 1 else "infra/pubsub/topics.json", encoding="utf-8"))
    base = f"http://{host}/v1/projects/{project}"
    for topic in spec["topics"]:
        name = topic["name"]
        print(f"topic {name}: {put(f'{base}/topics/{name}', {})}")
        for sub in topic.get("subscriptions", []):
            body = {"topic": f"projects/{project}/topics/{name}",
                    "ackDeadlineSeconds": sub.get("ack_deadline_seconds", 60),
                    "enableMessageOrdering": bool(sub.get("message_ordering"))}
            sub_name = sub["name"]
            print(f"  subscription {sub_name}: {put(f'{base}/subscriptions/{sub_name}', body)}")


if __name__ == "__main__":
    main()
