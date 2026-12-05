"""
dispatch.py - starts the "Retrain now" Job only when a request waits (ADR 0045).

    python -m riffle_trainer.dispatch            # the hourly CronJob retrain-dispatch

The heavy CronJob retrain-requests (8 CPU, 32 GiB, Kueue queue training, Spot) is suspended for good and serves only
as a template. Every hour this small pod checks, per active tenant (listed through the riffle_lifecycle role) and as
that tenant under row-level security (app.tenant_id set), whether any retrain_requests row could be claimed: pending,
or running for longer than the stale lease retrain.py uses (STALE_HOURS, a pod that was lost).

- None: it logs that and exits 0, having started nothing.
- Some: it creates one Job from the template, as `kubectl create job --from=cronjob/retrain-requests` would (the
  jobTemplate's labels, annotations and spec, the annotation cronjob.kubernetes.io/instantiate=manual, an owner
  reference to the CronJob, the name retrain-requests-<unix time>), so the Job still goes through Kueue. Unless a
  Job of that CronJob is still active (waiting in Kueue or running): then it exits 0, because that Job claims
  every request before it ends.

Any error (the database, the Kubernetes API) is logged and the exit code is 1.

The Kubernetes API is reached in the cluster with the pod's service-account token and CA, through the standard
library only; the pod's Role allows get on cronjobs/retrain-requests and list and create on jobs, nothing else.

Settings: RIFFLE_DB_DSN (as the trainer), RIFFLE_DISPATCH_NAMESPACE (default: the pod's namespace, else riffle-ml),
RIFFLE_DISPATCH_CRONJOB (default retrain-requests).
"""
from __future__ import annotations

import json
import logging
import os
import ssl
import sys
import time
import urllib.error
import urllib.request

from .claims import CLAIMABLE, STALE_HOURS

log = logging.getLogger("riffle.trainer.dispatch")

SA_DIR = "/var/run/secrets/kubernetes.io/serviceaccount"
TEMPLATE = os.environ.get("RIFFLE_DISPATCH_CRONJOB") or "retrain-requests"
FINISHED = {"Complete", "Failed"}


class KubeError(RuntimeError):
    """The Kubernetes API answered with an error, or could not be reached."""


class Kube:
    """The in-cluster Kubernetes API, with the pod's service-account token (read on each call: it rotates)."""

    def __init__(self, sa_dir: str = SA_DIR, host: str | None = None, timeout: float = 15):
        host = host or os.environ.get("KUBERNETES_SERVICE_HOST")
        port = os.environ.get("KUBERNETES_SERVICE_PORT", "443")
        if not host:
            raise KubeError("not in a cluster: KUBERNETES_SERVICE_HOST is not set")
        self.base = f"https://{host}:{port}" if ":" not in host else f"https://[{host}]:{port}"
        self.sa_dir = sa_dir
        self.timeout = timeout
        self.ctx = ssl.create_default_context(cafile=os.path.join(sa_dir, "ca.crt"))

    def request(self, method: str, path: str, body: dict | None = None) -> dict:
        with open(os.path.join(self.sa_dir, "token")) as f:
            token = f.read().strip()
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.base + path, data=data, method=method, headers={
            "Authorization": f"Bearer {token}", "Accept": "application/json",
            **({"Content-Type": "application/json"} if data is not None else {})})
        try:
            with urllib.request.urlopen(req, context=self.ctx, timeout=self.timeout) as resp:
                return json.loads(resp.read() or b"{}")
        except urllib.error.HTTPError as err:
            detail = err.read().decode(errors="replace")[:500]
            raise KubeError(f"{method} {path}: HTTP {err.code}: {detail}") from err
        except (urllib.error.URLError, OSError) as err:
            raise KubeError(f"{method} {path}: {err}") from err


def namespace(sa_dir: str = SA_DIR) -> str:
    env = os.environ.get("RIFFLE_DISPATCH_NAMESPACE")
    if env:
        return env
    try:
        with open(os.path.join(sa_dir, "namespace")) as f:
            return f.read().strip() or "riffle-ml"
    except OSError:
        return "riffle-ml"


# ---------------------------------------------------------------- the database
def tenants(db) -> list[str]:
    """The active tenants, through riffle_lifecycle (no tenant's data); the same list retrain.py reads."""
    got, _, _ = db._run("SELECT tenant_id FROM tenants WHERE status = 'active' ORDER BY tenant_id", [])
    return got["tenant_id"].astype(str).tolist()


def waiting(db) -> dict[str, int]:
    """{tenant_id: claimable requests} for the tenants with any, each read as its tenant."""
    out = {}
    for tenant_id in tenants(db):
        got, _, _ = db._run(f"SELECT count(*) AS n FROM retrain_requests WHERE tenant_id = %s AND {CLAIMABLE}",
                            [tenant_id, STALE_HOURS], tenant_id=tenant_id)
        n = int(got.iloc[0]["n"]) if len(got) else 0
        if n:
            out[tenant_id] = n
    return out


# ---------------------------------------------------------------- the Kubernetes API
def finished(job: dict) -> bool:
    return any(c.get("type") in FINISHED and c.get("status") == "True"
               for c in (job.get("status") or {}).get("conditions") or [])


def owned_by(job: dict, cronjob: dict) -> bool:
    uid = cronjob["metadata"].get("uid")
    return any(r.get("kind") == "CronJob" and r.get("uid") == uid
               for r in job.get("metadata", {}).get("ownerReferences") or [])


def job_from(cronjob: dict, name: str) -> dict:
    """The Job `kubectl create job <name> --from=cronjob/<cronjob>` creates."""
    template = cronjob["spec"]["jobTemplate"]
    meta = template.get("metadata") or {}
    return {
        "apiVersion": "batch/v1",
        "kind": "Job",
        "metadata": {
            "name": name,
            "namespace": cronjob["metadata"]["namespace"],
            "labels": dict(meta.get("labels") or {}),
            "annotations": {"cronjob.kubernetes.io/instantiate": "manual", **(meta.get("annotations") or {})},
            "ownerReferences": [{"apiVersion": "batch/v1", "kind": "CronJob", "name": cronjob["metadata"]["name"],
                                 "uid": cronjob["metadata"]["uid"], "controller": True}],
        },
        "spec": template["spec"],
    }


def dispatch(db, kube, ns: str, template: str = TEMPLATE, now=time.time) -> dict:
    """Check, then start one Job when needed. Returns what it did; raises on any error."""
    pending = waiting(db)
    if not pending:
        return {"action": "none", "reason": "no request waiting", "pending": 0}
    total = sum(pending.values())
    cronjob = kube.request("GET", f"/apis/batch/v1/namespaces/{ns}/cronjobs/{template}")
    jobs = kube.request("GET", f"/apis/batch/v1/namespaces/{ns}/jobs").get("items") or []
    active = sorted(j["metadata"]["name"] for j in jobs if owned_by(j, cronjob) and not finished(j))
    if active:
        return {"action": "none", "reason": "a Job is still active", "active": active, "pending": total,
                "tenants": len(pending)}
    body = job_from(cronjob, f"{template}-{int(now())}")
    made = kube.request("POST", f"/apis/batch/v1/namespaces/{ns}/jobs", body)
    return {"action": "created", "job": made.get("metadata", {}).get("name", body["metadata"]["name"]),
            "pending": total, "tenants": len(pending)}


def main(argv=None, db=None, kube=None, ns=None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    try:
        if db is None:
            from .db import Database
            db = Database()
        out = dispatch(db, kube if kube is not None else Kube(), ns or namespace())
    except Exception as err:                           # noqa: BLE001  logged, and the CronJob's run fails
        log.error("dispatch failed: %s: %s", type(err).__name__, err)
        print(json.dumps({"action": "error", "error": f"{type(err).__name__}: {err}"[:500]}))
        return 1
    log.info("dispatch: %s", out)
    print(json.dumps(out))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
