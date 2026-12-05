"""A repo's earlier rows with their sidecars, uploaded by the backfill and downloaded by the service.

Live rows then get repo-wide columns from the batch miner's own code. Fail open: no bucket or object leaves them null.
"""
from __future__ import annotations

import json
import logging
import os
from datetime import datetime, timezone

from .workspace import _safe

log = logging.getLogger("pr_miner.history")

FILE = "history.partial.jsonl"
PREFIX = "pr-miner-history"
SIDECARS = ("_repo_local", "__merge_signals__")     # features.repo_local.SIDECAR, features.merge_signals.SIDECAR


def object_key(tenant: str, repo: str) -> str:
    owner, name = repo.split("/", 1)
    return f"{PREFIX}/{_safe(tenant)}/{_safe(owner)}__{_safe(name)}/{FILE}"


def sidecars_from_checkpoint(ckpt_path: str, repo: str) -> dict:
    """{pr_number: {sidecar key: value}} from a batch checkpoint; the last line of a PR wins."""
    out: dict = {}
    try:
        with open(ckpt_path, encoding="utf-8") as fh:
            for line in fh:
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(r, dict) or str(r.get("repo", "")).lower() != repo.lower():
                    continue
                sc = {k: r[k] for k in SIDECARS if r.get(k)}
                if r.get("pr_number") is not None and sc:
                    out[r["pr_number"]] = sc
    except OSError:
        pass
    return out


def with_sidecars(rows: list[dict], sidecars: dict) -> list[dict]:
    """The finished rows with their sidecars put back; rows without one cannot be history and are left out."""
    return [{**r, **sidecars[r.get("pr_number")]} for r in rows if r.get("pr_number") in sidecars]


def write_rows(path: str, rows: list[dict]) -> None:
    """Atomically: written beside itself, then renamed over it."""
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        for r in rows:
            fh.write(json.dumps(r, default=str) + "\n")
    os.replace(tmp, path)


class HistoryStore:
    """The history files in the snapshots bucket; `client` is a storage.Client or a test fake."""

    def __init__(self, bucket: str, client=None):
        self.bucket_name, self._client = bucket, client

    @property
    def client(self):
        if self._client is None:
            from google.cloud import storage  # noqa: PLC0415  only where a bucket is configured
            self._client = storage.Client()
        return self._client

    def upload(self, tenant: str, repo: str, path: str) -> str:
        key = object_key(tenant, repo)
        self.client.bucket(self.bucket_name).blob(key).upload_from_filename(path, content_type="application/x-ndjson")
        return key

    def download_if_newer(self, tenant: str, repo: str, dest: str) -> bool:
        """Download to `dest` when missing or older than the object; True if written. Raises on GCS errors."""
        blob = self.client.bucket(self.bucket_name).get_blob(object_key(tenant, repo))
        if blob is None:
            return False
        updated = blob.updated
        if updated is not None and updated.tzinfo is None:
            updated = updated.replace(tzinfo=timezone.utc)
        if os.path.isfile(dest) and updated is not None:
            local = datetime.fromtimestamp(os.path.getmtime(dest), timezone.utc)
            if local >= updated:
                return False
        tmp = f"{dest}.{os.getpid()}.download"
        try:
            blob.download_to_filename(tmp)
            if updated is not None:
                ts = updated.timestamp()
                os.utime(tmp, (ts, ts))        # the local file is as new as the object it came from
            os.replace(tmp, dest)
        finally:
            if os.path.exists(tmp):
                os.remove(tmp)
        return True


def from_env(env=os.environ) -> HistoryStore | None:
    """A store for BUCKET_SNAPSHOTS, or None when it is unset."""
    bucket = env.get("BUCKET_SNAPSHOTS", "").strip()
    return HistoryStore(bucket) if bucket else None
