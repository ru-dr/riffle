"""
retrain.py - retrains of repo models: today's automatic ones (ADR 0037) and "Retrain now" requests (ADR 0043).

    python -m riffle_trainer.retrain                              # list what would be trained
    python -m riffle_trainer.retrain --apply                      # train it all (the daily CronJob)
    python -m riffle_trainer.retrain --apply --requested-only     # only the dashboard's requests (every 15 minutes)

The daily health job (pipelines/training/outcome/health.py) decides, per tenant and repo, whether a repo's own model
is due: on its schedule with enough new outcomes, or now because the repo drifted (org_rules model.lifecycle.retrain).
It writes the reason into that day's model_health row. This job reads today's rows of every active tenant (listed
through the riffle_lifecycle role; each tenant's rows with app.tenant_id set) and runs each due repo as an ordinary
repo run, with the tenant's calibration method.

Before those, it takes the requests an admin made on the dashboard (table retrain_requests, reason manual): tenants
take turns, one request each per round, and each request is claimed (pending to running) before it is trained, so
two runs never train the same request. A repo that is both requested and due today trains once. A request ends done
(with the version registered), failed (the run failed) or refused (the trainer refused it: a plan without repo
models, a bad setting). A request left running for STALE_HOURS (a pod that was lost) is claimed again.

Each run registers a version without an alias; promote.py decides whether it serves. A run that fails is reported
and the others go on; the exit code is 1 when any failed.

Settings: those of the trainer (README), plus RIFFLE_RETRAIN_ROWS (the latest PRs a run trains on; default 20000).
"""
from __future__ import annotations

import argparse
import json
import os
import sys

import lifecycle as L

from .jobs import REPO, Trainer

ROWS = int(os.environ.get("RIFFLE_RETRAIN_ROWS", "20000"))
# Longer than the CronJobs' activeDeadlineSeconds (4 h): a request still running after this lost its pod.
STALE_HOURS = 5

CLAIMABLE = ("(status = 'pending' OR (status = 'running' AND started_at < now() - make_interval(hours => %s)))")


def tenants(db) -> list[str]:
    """The active tenants, through riffle_lifecycle (no tenant's data)."""
    got, _, _ = db._run("SELECT tenant_id FROM tenants WHERE status = 'active' ORDER BY tenant_id", [])
    return got["tenant_id"].astype(str).tolist()


def calibration(db, tenant_id: str) -> str:
    """The tenant's calibration method; tenant_settings.rules null or absent: the default."""
    got, _, _ = db._run("SELECT rules FROM tenant_settings WHERE tenant_id = %s", [tenant_id], tenant_id=tenant_id)
    rules = got.iloc[0]["rules"] if len(got) else None
    lifecycle, _ = L.settings(rules if isinstance(rules, dict) else None)
    return lifecycle["calibration"]["method"]


def due(db, active: list[str] | None = None) -> list[dict]:
    """Today's due repos of every active tenant: [{tenant_id, repo, reason, calibration}]."""
    out = []
    for tenant_id in tenants(db) if active is None else active:
        rows, _, _ = db._run(
            "SELECT DISTINCT repo, retrain_reason FROM model_health WHERE tenant_id = %s AND day = current_date "
            "AND retrain_reason IS NOT NULL ORDER BY repo", [tenant_id], tenant_id=tenant_id)
        if rows.empty:
            continue
        method = calibration(db, tenant_id)
        for repo, reason in rows.drop_duplicates("repo").itertuples(index=False):
            out.append({"tenant_id": tenant_id, "repo": repo, "reason": reason, "calibration": method})
    return out


def requested(db, active: list[str] | None = None) -> list[dict]:
    """The requests that could be claimed now, without claiming them (for listing)."""
    out = []
    for tenant_id in tenants(db) if active is None else active:
        rows, _, _ = db._run(
            f"SELECT id, repo, requested_by FROM retrain_requests WHERE tenant_id = %s AND {CLAIMABLE} "
            "ORDER BY requested_at, id", [tenant_id, STALE_HOURS], tenant_id=tenant_id)
        for req_id, repo, by in rows.itertuples(index=False):
            out.append({"tenant_id": tenant_id, "repo": repo, "reason": "manual", "request": int(req_id),
                        "requested_by": by})
    return out


def claim(db, tenant_id: str) -> dict | None:
    """Move the tenant's oldest claimable request to running and return it; None when there is none. One statement,
    with SKIP LOCKED, so two runs at once never take the same request."""
    rows = db._write(
        "UPDATE retrain_requests r SET status = 'running', started_at = now() "
        f"FROM (SELECT id FROM retrain_requests WHERE tenant_id = %s AND {CLAIMABLE} "
        "      ORDER BY requested_at, id LIMIT 1 FOR UPDATE SKIP LOCKED) c "
        "WHERE r.id = c.id RETURNING r.id, r.repo, r.requested_by",
        [tenant_id, STALE_HOURS], tenant_id=tenant_id)
    if not rows:
        return None
    req_id, repo, by = rows[0]
    return {"tenant_id": tenant_id, "repo": repo, "reason": "manual", "request": int(req_id), "requested_by": by}


def finish(db, tenant_id: str, req_id: int, status: str, version: str | None = None, error: str | None = None):
    db._write(
        "UPDATE retrain_requests SET status = %s, handled_at = now(), registered_version = %s, error = %s "
        "WHERE id = %s AND tenant_id = %s AND status = 'running'",
        [status, version, (error or None) and str(error)[:500], req_id, tenant_id], tenant_id=tenant_id)


def train(trainer: Trainer, d: dict, rows: int) -> dict:
    try:
        job = trainer.submit(REPO, rows, repo=d["repo"], tenant_id=d["tenant_id"], calibration=d["calibration"],
                             wait=True)
        return {**d, "state": job.state, "job": job.id, "error": job.error,
                "registered": (job.result or {}).get("registered")}
    except ValueError as err:                          # refused: a free plan, a bad setting
        return {**d, "state": "refused", "error": str(err)}


def run(trainer: Trainer, do_apply: bool, rows: int = ROWS, requested_only: bool = False) -> list[dict]:
    db = trainer.db
    active = tenants(db)
    done, trained = [], set()
    if not do_apply:
        listed = requested(db, active)
        keys = {(d["tenant_id"], d["repo"]) for d in listed}
        due_now = [] if requested_only else [d for d in due(db, active) if (d["tenant_id"], d["repo"]) not in keys]
        return [{**d, "state": "would train"} for d in listed + due_now]

    # The dashboard's requests: tenants take turns, one each per round.
    turn, methods = list(active), {}
    while turn:
        for tenant_id in list(turn):
            req = claim(db, tenant_id)
            if req is None:
                turn.remove(tenant_id)
                continue
            try:
                methods.setdefault(tenant_id, calibration(db, tenant_id))
                out = train(trainer, {**req, "calibration": methods[tenant_id]}, rows)
            except Exception as err:                   # noqa: BLE001  the request must not stay running
                out = {**req, "state": "failed", "error": f"{type(err).__name__}: {err}"}
            version = (out.get("registered") or {}).get("version")
            status = {"done": "done", "refused": "refused"}.get(out["state"], "failed")
            finish(db, tenant_id, req["request"], status, version if status == "done" else None,
                   None if status == "done" else out.get("error"))
            trained.add((tenant_id, req["repo"]))
            done.append(out)

    if not requested_only:
        for d in due(db, active):
            if (d["tenant_id"], d["repo"]) not in trained:
                done.append(train(trainer, d, rows))
    return done


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--apply", action="store_true", help="train; without it, only list what is due")
    ap.add_argument("--requested-only", action="store_true",
                    help="only the dashboard's Retrain now requests, not today's automatic retrains")
    args = ap.parse_args(argv)
    done = run(Trainer(), args.apply, requested_only=args.requested_only)
    for d in done:
        print(json.dumps(d, default=str))
    failed = [d for d in done if d["state"] == "failed"]
    print(json.dumps({"applied": args.apply, "requested_only": args.requested_only, "due": len(done),
                      "failed": len(failed)}))
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
