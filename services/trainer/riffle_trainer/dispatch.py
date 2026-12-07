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

The global model (ADR 0047), only with RIFFLE_GLOBAL_RETRAIN_DISPATCH=1 (off unless set): the same run then reads
global_model_health (a platform table of aggregates, no row-level security) for the newest row of today or yesterday
(UTC) that health.py marked retrain_due and that no run has dispatched yet (dispatched_at null).

- None, or a global retrain was dispatched less than RIFFLE_GLOBAL_RETRAIN_COOLDOWN_HOURS ago (default 168, a week:
  drift that persists while a new version waits for promotion must not start a 4-hour run every day): nothing.
- A Job of the CronJob global-training still active (its weekly run, or one dispatched before): nothing; the row
  stays and is looked at again the next hour.
- Else it claims the row (dispatched_at and dispatched_job set, only where dispatched_at was null, so a row starts at
  most one Job) and creates one Job from global-training as above, named global-training-<unix time>; that works
  while the CronJob is suspended. If the Job cannot be created, the claim is cleared for the next hour.

The global part fails open: its errors are logged and reported under "global" in the output, never change the exit
code, and never stop the tenants' requests from being dispatched (they are handled first, and either way).

The Kubernetes API is reached in the cluster with the pod's service-account token and CA, through the standard
library only; the pod's Role allows get on cronjobs/retrain-requests and cronjobs/global-training and list and
create on jobs, nothing else.

Settings: RIFFLE_DB_DSN (as the trainer), RIFFLE_DISPATCH_NAMESPACE (default: the pod's namespace, else riffle-ml),
RIFFLE_DISPATCH_CRONJOB (default retrain-requests), RIFFLE_GLOBAL_RETRAIN_DISPATCH (1 to dispatch global retrains;
default off), RIFFLE_GLOBAL_CRONJOB (default global-training), RIFFLE_GLOBAL_RETRAIN_COOLDOWN_HOURS (default 168).
"""
from __future__ import annotations

import copy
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
GLOBAL_TEMPLATE = os.environ.get("RIFFLE_GLOBAL_CRONJOB") or "global-training"
GLOBAL_MAX_AGE_DAYS = 1                               # today's row, or yesterday's if the dispatcher missed it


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


def job_from(cronjob: dict, name: str, trigger: str | None = None) -> dict:
    """The Job `kubectl create job <name> --from=cronjob/<cronjob>` creates. `trigger`, when given, is put on the pod
    as the annotation riffle.dev/trigger, so the run can say why it ran (global-training's note: drift, not weekly)."""
    template = cronjob["spec"]["jobTemplate"]
    meta = template.get("metadata") or {}
    spec = template["spec"]
    if trigger:
        spec = copy.deepcopy(spec)
        pod_meta = spec.setdefault("template", {}).setdefault("metadata", {})
        pod_meta["annotations"] = {**(pod_meta.get("annotations") or {}), "riffle.dev/trigger": trigger}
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
        "spec": spec,
    }


def active_jobs(kube, ns: str, template: str) -> tuple[dict, list[str]]:
    """The template CronJob, and the names of its Jobs that have not finished (waiting in Kueue or running)."""
    cronjob = kube.request("GET", f"/apis/batch/v1/namespaces/{ns}/cronjobs/{template}")
    jobs = kube.request("GET", f"/apis/batch/v1/namespaces/{ns}/jobs").get("items") or []
    return cronjob, sorted(j["metadata"]["name"] for j in jobs if owned_by(j, cronjob) and not finished(j))


def dispatch(db, kube, ns: str, template: str = TEMPLATE, now=time.time) -> dict:
    """Check, then start one Job when needed. Returns what it did; raises on any error."""
    pending = waiting(db)
    if not pending:
        return {"action": "none", "reason": "no request waiting", "pending": 0}
    total = sum(pending.values())
    cronjob, active = active_jobs(kube, ns, template)
    if active:
        return {"action": "none", "reason": "a Job is still active", "active": active, "pending": total,
                "tenants": len(pending)}
    body = job_from(cronjob, f"{template}-{int(now())}")
    made = kube.request("POST", f"/apis/batch/v1/namespaces/{ns}/jobs", body)
    return {"action": "created", "job": made.get("metadata", {}).get("name", body["metadata"]["name"]),
            "pending": total, "tenants": len(pending)}


# ---------------------------------------------------------------- the global model (ADR 0047)
def global_enabled() -> bool:
    return os.environ.get("RIFFLE_GLOBAL_RETRAIN_DISPATCH", "").strip().lower() in ("1", "true", "yes")


def cooldown_hours() -> float:
    return float(os.environ.get("RIFFLE_GLOBAL_RETRAIN_COOLDOWN_HOURS") or 168)


def global_due(db) -> dict | None:
    """The newest recent global_model_health row marked retrain_due that no run has dispatched; None: none."""
    got, _, _ = db._run(
        "SELECT day, model_version, retrain_reason FROM global_model_health "
        "WHERE retrain_due AND dispatched_at IS NULL AND day >= (now() AT TIME ZONE 'UTC')::date - %s "
        "ORDER BY day DESC, checked_at DESC LIMIT 1", [GLOBAL_MAX_AGE_DAYS])
    if not len(got):
        return None
    row = got.iloc[0]
    return {"day": str(row["day"]), "model_version": str(row["model_version"]),
            "reason": None if row["retrain_reason"] is None else str(row["retrain_reason"])}


def last_global_dispatch(db, hours: float) -> str | None:
    """When a global retrain was last dispatched, if less than `hours` ago."""
    got, _, _ = db._run(
        "SELECT dispatched_at AS at FROM global_model_health "
        "WHERE dispatched_at > now() - make_interval(secs => %s) ORDER BY dispatched_at DESC LIMIT 1",
        [float(hours) * 3600])
    return str(got.iloc[0]["at"]) if len(got) else None


def dispatch_global(db, kube, ns: str, template: str = GLOBAL_TEMPLATE, now=time.time) -> dict:
    """Start one global-training Job for a due global_model_health row, at most one per row. Raises on any error."""
    due = global_due(db)
    if due is None:
        return {"action": "none", "reason": "no global retrain due"}
    hours = cooldown_hours()
    recent = last_global_dispatch(db, hours) if hours > 0 else None
    if recent is not None:
        return {"action": "none", "reason": f"a global retrain was dispatched within {hours:g} hours",
                "last_dispatched_at": recent, "due": due}
    cronjob, active = active_jobs(kube, ns, template)
    if active:
        return {"action": "none", "reason": "a global-training Job is still active", "active": active, "due": due}
    name = f"{template}-{int(now())}"
    claimed = db._write(
        "UPDATE global_model_health SET dispatched_at = now(), dispatched_job = %s "
        "WHERE day = %s AND model_version = %s AND dispatched_at IS NULL RETURNING day",
        [name, due["day"], due["model_version"]])
    if not claimed:                                    # another run took it between the read and now
        return {"action": "none", "reason": "the due row was already dispatched", "due": due}
    try:
        made = kube.request("POST", f"/apis/batch/v1/namespaces/{ns}/jobs", job_from(cronjob, name, trigger="drift"))
    except Exception:
        # No Job: give the row back, so the next hour tries again. If this fails as well the row stays claimed and
        # the weekly schedule is the fallback; the original error is the one reported.
        try:
            db._write("UPDATE global_model_health SET dispatched_at = NULL, dispatched_job = NULL "
                      "WHERE day = %s AND model_version = %s AND dispatched_job = %s",
                      [due["day"], due["model_version"], name])
        except Exception as err:                       # noqa: BLE001
            log.error("could not clear the global retrain claim: %s: %s", type(err).__name__, err)
        raise
    return {"action": "created", "job": made.get("metadata", {}).get("name", name), "due": due}


def global_part(db, kube, ns: str) -> dict:
    """dispatch_global, failing open: an error is logged and reported, never raised."""
    try:
        if db is None or kube is None:
            raise RuntimeError("no database or Kubernetes API client")
        return dispatch_global(db, kube, ns)
    except Exception as err:                           # noqa: BLE001  never blocks the tenants' requests
        log.error("global retrain dispatch failed: %s: %s", type(err).__name__, err)
        return {"action": "error", "error": f"{type(err).__name__}: {err}"[:500]}


def main(argv=None, db=None, kube=None, ns=None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    ns, code = ns or namespace(), 0
    try:
        if db is None:
            from .db import Database
            db = Database()
        if kube is None:
            kube = Kube()
        out = dispatch(db, kube, ns)
    except Exception as err:                           # noqa: BLE001  logged, and the CronJob's run fails
        log.error("dispatch failed: %s: %s", type(err).__name__, err)
        out, code = {"action": "error", "error": f"{type(err).__name__}: {err}"[:500]}, 1
    if global_enabled():                               # after the tenants' requests, whatever happened to them
        out["global"] = global_part(db, kube, ns)
    if code == 0:
        log.info("dispatch: %s", out)
    print(json.dumps(out, default=str))
    return code


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
