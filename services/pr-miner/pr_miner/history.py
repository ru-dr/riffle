"""The repo's earlier rows WITH their sidecars (history.partial.jsonl), handed from the backfill to the pr-miner (ADR 0044).

    backfill (CronJob, tenant-workflow)                           pr-miner (Deployment)
    mine_repo(out_path=...) -> <out>.partial.jsonl                 before mining a PR of the repo:
      (the batch checkpoint: each row before its sidecars           object newer than the local file?
       are stripped)                                                  -> download into the state dir
    -> the finished rows + their sidecars from the checkpoint      -> library.mine_open_pr(history_rows=...)
    -> upload  gs://<BUCKET_SNAPSHOTS>/pr-miner-history/<tenant>/<owner>__<name>/history.partial.jsonl

The rows are the batch run's finished rows with the sidecars its own checkpoint kept for them, so the repo-wide
columns of a live row are computed by the batch code from the same sidecars a training run uses (features.merge_signals,
features.repo_local), point-in-time at the live PR's open. Nothing here re-implements the miner. One object per
tenant and repo, overwritten by each backfill of the repo. Fail open: no bucket, no object or a GCS error leaves
the columns null, as without history; the error is logged.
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
    """{pr_number: {sidecar key: value}} of this repo's lines in a batch checkpoint (<out>.partial.jsonl), the last
    line of a PR winning, as in mine_repo.load_checkpoint. A line that does not parse is skipped."""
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
    """The finished rows (repo-wide columns and flaky-CI corrections as the batch run left them) with their PR's
    sidecars put back; rows with no sidecar are left out (they cannot be history)."""
    return [{**r, **sidecars[r.get("pr_number")]} for r in rows if r.get("pr_number") in sidecars]


def write_rows(path: str, rows: list[dict]) -> None:
    """Atomically: written beside itself, then renamed over it."""
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        for r in rows:
            fh.write(json.dumps(r, default=str) + "\n")
    os.replace(tmp, path)


class HistoryStore:
    """The history files in the snapshots bucket. `client` is a google.cloud.storage.Client or a fake with the
    same bucket(name).blob(key) / get_blob(key) surface; made on first use when not given."""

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
        """Download the repo's history to `dest` when the local file is missing or older than the object. Returns
        True when a new file was written. Raises on a GCS error (the caller fails open)."""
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
    """BUCKET_SNAPSHOTS from riffle-platform-settings (Terraform); None without it (history is then not handed over)."""
    bucket = env.get("BUCKET_SNAPSHOTS", "").strip()
    return HistoryStore(bucket) if bucket else None
