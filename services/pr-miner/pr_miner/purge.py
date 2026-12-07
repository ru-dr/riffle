"""Deletes the data of installations uninstalled 30 or more days ago (`python -m pr_miner purge [--apply]`).

The dashboard tells an uninstalled account its data is deleted 30 days after the uninstall. The installation worker
marks the tenant `deleting` (a trigger stamps `tenants.deleting_since`); an `unsuspend` or a `created` event for the
same installation id sets it back to `active` and clears the stamp. A fresh install gets a new installation id, so it
is a new, empty tenant; per-repo models are kept when an active installation has the same account login. Once a day this job, for
each tenant still `deleting` after 30 days:

1. reads the repos it had (repos, score_results, model_health) to name its per-repo MLflow models;
2. deletes its `tenants` row inside a transaction: ON DELETE CASCADE removes every tenant table's rows, its data key
   in `tenant_keys` included, and the row stays locked so an install event waits for the outcome;
3. still inside that transaction, deletes its objects outside Postgres: the encrypted score log
   (`score_log/tenant=<id>/` in BUCKET_SCORE_LOG), the pr-miner histories (`pr-miner-history/<id>/` in
   BUCKET_SNAPSHOTS), and each repo's registered model `riffle-outcome-{owner}-{repo}` and its training runs in
   MLflow (soft-deleted; the weekly `mlflow gc` removes them and their artifacts 30 days later), unless another
   installation of the same account still uses those models;
4. commits. Any failure rolls the row back, so the next run tries the whole tenant again: every step is idempotent.

Without --apply (or with --dry-run) it only reports what it would delete. Exit 1 if any tenant failed.
"""
from __future__ import annotations

import argparse
import json
import logging
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from datetime import datetime

from .workspace import _safe

log = logging.getLogger("pr_miner.purge")

PURGE_AFTER_DAYS = 30           # the dashboard's promise; the database enforces the same (riffle_tenant_purge_due)
SCORE_LOG_PREFIX = "score_log/tenant={tenant}/"          # scorelog_writer.files.object_name
HISTORY_PREFIX = "pr-miner-history/{tenant}/"            # history.object_key
DEFAULT_MODEL_TEMPLATE = "riffle-outcome-{owner}-{repo}"
DEFAULT_EXPERIMENT = "riffle-outcome"

DUE = ("status = 'deleting' AND deleting_since <= now() - make_interval(days => %s)")


def model_name(repo: str, template: str = DEFAULT_MODEL_TEMPLATE) -> str:
    """The per-repo model name, exactly as the scorer and the trainer build it (riffle_scorer.registry.model_name)."""
    owner, _, name = repo.partition("/")
    slug = lambda s: re.sub(r"[^A-Za-z0-9_.-]+", "-", s.strip()).strip("-").lower()  # noqa: E731
    return template.format(owner=slug(owner), repo=slug(name), slug=slug(repo.replace("/", "-")))


@dataclass
class Tenant:
    tenant_id: str
    account_login: str
    deleting_since: datetime


class Store:
    """tenants and the repo names of tenants due for deletion; logs in with riffle_tenant_purge only."""

    def __init__(self, conninfo: str, conn=None):
        if conn is None:
            import psycopg
            conn = psycopg.connect(conninfo, autocommit=True, connect_timeout=10)
        self.conn = conn

    def due(self, days: int = PURGE_AFTER_DAYS) -> list[Tenant]:
        rows = self.conn.execute(
            f"SELECT tenant_id, account_login, deleting_since FROM tenants WHERE {DUE} ORDER BY deleting_since",
            (days,)).fetchall()
        return [Tenant(*r) for r in rows]

    def account_in_use(self, t: Tenant, days: int = PURGE_AFTER_DAYS) -> bool:
        """Another installation of the same account that is not itself due: GitHub gives a reinstall a new id, and
        that installation uses the same per-repo model names."""
        return self.conn.execute(
            f"SELECT EXISTS (SELECT 1 FROM tenants WHERE lower(account_login) = lower(%s) AND tenant_id <> %s "
            f"AND NOT ({DUE}))", (t.account_login, t.tenant_id, days)).fetchone()[0]

    def repos(self, tenant_id: str) -> list[str]:
        rows = self.conn.execute(
            "SELECT full_name FROM repos WHERE tenant_id = %s "
            "UNION SELECT DISTINCT repo FROM score_results WHERE tenant_id = %s "
            "UNION SELECT DISTINCT repo FROM model_health WHERE tenant_id = %s",
            (tenant_id, tenant_id, tenant_id)).fetchall()
        return sorted({r[0] for r in rows if r[0] and "/" in r[0]})

    def transaction(self):
        return self.conn.transaction()

    def delete(self, tenant_id: str, days: int = PURGE_AFTER_DAYS) -> bool:
        """Delete the row if it is still due (not installed again since it was listed); cascades to every table."""
        return self.conn.execute(f"DELETE FROM tenants WHERE tenant_id = %s AND {DUE} RETURNING tenant_id",
                                 (tenant_id, days)).fetchone() is not None


class Bucket:
    """Objects under a prefix in one bucket; `client` is a storage.Client or a test fake."""

    def __init__(self, name: str, client=None):
        self.name, self._client = name, client

    @property
    def client(self):
        if self._client is None:
            from google.cloud import storage  # noqa: PLC0415
            self._client = storage.Client()
        return self._client

    def list(self, prefix: str) -> list[str]:
        return [b.name for b in self.client.list_blobs(self.name, prefix=prefix)]

    def delete(self, prefix: str) -> int:
        from google.api_core.exceptions import NotFound  # noqa: PLC0415
        bucket, n = self.client.bucket(self.name), 0
        for name in self.list(prefix):
            try:
                bucket.blob(name).delete()
            except NotFound:            # deleted by an earlier, interrupted run
                pass
            n += 1
        return n


class MlflowError(Exception):
    pass


class Mlflow:
    """The few MLflow REST calls the purge needs; no mlflow package in this image."""

    def __init__(self, uri: str, experiment: str = DEFAULT_EXPERIMENT, timeout: float = 30.0, opener=None):
        self.uri, self.experiment, self.timeout = uri.rstrip("/"), experiment, timeout
        self.open = opener or urllib.request.urlopen

    def _call(self, method: str, path: str, body: dict | None = None, query: dict | None = None) -> dict | None:
        """The JSON answer, or None for RESOURCE_DOES_NOT_EXIST."""
        url = f"{self.uri}/api/2.0/mlflow/{path}" + (f"?{urllib.parse.urlencode(query)}" if query else "")
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(url, data=data, method=method,
                                     headers={"Content-Type": "application/json", "User-Agent": "riffle-purge"})
        try:
            with self.open(req, timeout=self.timeout) as res:
                raw = res.read()
        except urllib.error.HTTPError as e:
            text = e.read().decode("utf-8", "replace") if e.fp else ""
            if e.code == 404 or "RESOURCE_DOES_NOT_EXIST" in text:
                return None
            raise MlflowError(f"{method} {path}: {e.code} {text[:200]}") from e
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            raise MlflowError(f"{method} {path}: {e}") from e
        return json.loads(raw or b"{}")

    def model_exists(self, name: str) -> bool:
        return self._call("GET", "registered-models/get", query={"name": name}) is not None

    def delete_model(self, name: str) -> bool:
        """True if it was there."""
        if not self.model_exists(name):
            return False
        self._call("DELETE", "registered-models/delete", {"name": name})
        return True

    def runs(self, repo: str) -> list[str]:
        """Active runs the trainer logged for this repo (tags scope=repo, repo=<owner/name>)."""
        exp = self._call("GET", "experiments/get-by-name", query={"experiment_name": self.experiment})
        if not exp:
            return []
        quoted = repo.replace("\\", "\\\\").replace("'", "\\'")
        out, token = [], None
        while True:
            body = {"experiment_ids": [exp["experiment"]["experiment_id"]], "max_results": 1000,
                    "filter": f"tags.scope = 'repo' AND tags.repo = '{quoted}'", "run_view_type": "ACTIVE_ONLY"}
            if token:
                body["page_token"] = token
            page = self._call("POST", "runs/search", body) or {}
            out += [r["info"]["run_id"] for r in page.get("runs", [])]
            token = page.get("next_page_token")
            if not token:
                return out

    def delete_run(self, run_id: str) -> None:
        self._call("POST", "runs/delete", {"run_id": run_id})


@dataclass
class Purger:
    store: Store
    score_log: Bucket | None
    snapshots: Bucket | None
    mlflow: Mlflow | None
    template: str = DEFAULT_MODEL_TEMPLATE
    apply: bool = False

    def outside(self, t: Tenant, repos: list[str], keep_models: bool) -> dict:
        """Delete (or, dry, count) the tenant's objects outside Postgres."""
        out = {"score_log_objects": None, "history_objects": None, "models": [], "runs": 0, "models_kept": keep_models}
        for key, bucket, prefix in (("score_log_objects", self.score_log, SCORE_LOG_PREFIX.format(tenant=t.tenant_id)),
                                    ("history_objects", self.snapshots, HISTORY_PREFIX.format(tenant=_safe(t.tenant_id)))):
            if bucket is not None:
                out[key] = bucket.delete(prefix) if self.apply else len(bucket.list(prefix))
        if self.mlflow is not None and not keep_models:
            for repo in repos:
                name = model_name(repo, self.template)
                if (self.mlflow.delete_model(name) if self.apply else self.mlflow.model_exists(name)):
                    out["models"].append(name)
                runs = self.mlflow.runs(repo)
                if self.apply:
                    for run_id in runs:
                        self.mlflow.delete_run(run_id)
                out["runs"] += len(runs)
        return out

    def purge(self, t: Tenant) -> str:
        ctx = {"tenant_id": t.tenant_id, "deleting_since": t.deleting_since.isoformat(), "dry_run": not self.apply}
        keep_models = self.store.account_in_use(t)
        if not self.apply:
            repos = self.store.repos(t.tenant_id)
            done = self.outside(t, repos, keep_models)
            log.info("would purge tenant", extra={**ctx, "repos": len(repos), **done})
            return "would_purge"
        with self.store.transaction():
            repos = self.store.repos(t.tenant_id)
            if not self.store.delete(t.tenant_id):
                log.info("tenant no longer due (installed again?): kept", extra=ctx)
                return "kept"
            done = self.outside(t, repos, keep_models)     # an error here rolls the delete back
        log.info("purged tenant", extra={**ctx, "repos": len(repos), **done})
        return "purged"

    def run(self) -> dict:
        results: dict[str, int] = {}
        tenants = self.store.due()
        log.info("tenants due for deletion", extra={"tenants": len(tenants), "dry_run": not self.apply,
                                                    "after_days": PURGE_AFTER_DAYS})
        for t in tenants:
            try:
                r = self.purge(t)
            except Exception:  # noqa: BLE001  one tenant's failure must not stop the others; retried tomorrow
                log.exception("purge failed: tenant kept, retried next run", extra={"tenant_id": t.tenant_id})
                r = "failed"
            results[r] = results.get(r, 0) + 1
        log.info("purge done", extra={"results": results, "dry_run": not self.apply})
        return results


def from_env(apply: bool, env=os.environ) -> Purger:
    missing = [k for k in ("RIFFLE_DB_DSN", "BUCKET_SCORE_LOG", "BUCKET_SNAPSHOTS", "MLFLOW_TRACKING_URI")
               if not env.get(k, "").strip()]
    if apply and missing:
        # Deleting the row without its objects would orphan them: nothing would name them again.
        raise SystemExit(f"--apply needs {', '.join(missing)}")
    if "RIFFLE_DB_DSN" in missing:
        raise SystemExit("RIFFLE_DB_DSN is required")
    for k in missing:
        log.warning("not set: %s is skipped in this dry run", k)
    bucket = lambda k: Bucket(env[k].strip()) if env.get(k, "").strip() else None  # noqa: E731
    uri = env.get("MLFLOW_TRACKING_URI", "").strip()
    return Purger(store=Store(env["RIFFLE_DB_DSN"]), score_log=bucket("BUCKET_SCORE_LOG"),
                  snapshots=bucket("BUCKET_SNAPSHOTS"),
                  mlflow=Mlflow(uri, env.get("MLFLOW_EXPERIMENT") or DEFAULT_EXPERIMENT) if uri else None,
                  template=env.get("RIFFLE_MODEL_TEMPLATE") or DEFAULT_MODEL_TEMPLATE, apply=apply)


def main(argv: list[str]) -> int:
    from .runtime import setup_logging
    setup_logging()
    p = argparse.ArgumentParser(prog="python -m pr_miner purge")
    mode = p.add_mutually_exclusive_group()
    mode.add_argument("--apply", action="store_true", help="delete; without it nothing is changed")
    mode.add_argument("--dry-run", action="store_true", help="report what would be deleted (the default)")
    args = p.parse_args(argv)
    results = from_env(apply=args.apply).run()
    return 1 if results.get("failed") else 0
