"""What the pr-miner service and the history backfill share: JSON logs, the Pub/Sub publisher and the repo miner's
library. Kept out of __main__ so `python -m pr_miner backfill` does not import __main__ a second time (its metrics
would then be registered twice)."""
from __future__ import annotations

import json
import logging
import os
import sys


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
