"""
retrain.py - today's automatic retrains of repo models (ADR 0037).

    python -m riffle_trainer.retrain            # list what would be trained
    python -m riffle_trainer.retrain --apply    # train them, one after another (the daily CronJob)

The daily health job (pipelines/training/outcome/health.py) decides, per tenant and repo, whether a repo's own model
is due: on its schedule with enough new outcomes, or now because the repo drifted (org_rules model.lifecycle.retrain).
It writes the reason into that day's model_health row. This job reads today's rows of every active tenant (listed
through the riffle_lifecycle role; each tenant's rows with app.tenant_id set) and runs each due repo as an ordinary
repo run, with the tenant's calibration method. Each run registers a version without an alias; promote.py decides
whether it serves. A run that fails is reported and the others go on; the exit code is 1 when any failed.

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


def due(db) -> list[dict]:
    """Today's due repos of every active tenant: [{tenant_id, repo, reason, calibration}]."""
    out = []
    tenants, _, _ = db._run("SELECT tenant_id FROM tenants WHERE status = 'active' ORDER BY tenant_id", [])
    for tenant_id in tenants["tenant_id"].astype(str).tolist():
        rows, _, _ = db._run(
            "SELECT DISTINCT repo, retrain_reason FROM model_health WHERE tenant_id = %s AND day = current_date "
            "AND retrain_reason IS NOT NULL ORDER BY repo", [tenant_id], tenant_id=tenant_id)
        if rows.empty:
            continue
        # tenant_settings.rules (migration 20261208000001): the tenant's org_rules document; null: the defaults.
        got, _, _ = db._run("SELECT rules FROM tenant_settings WHERE tenant_id = %s", [tenant_id],
                            tenant_id=tenant_id)
        rules = got.iloc[0]["rules"] if len(got) else None
        lifecycle, _ = L.settings(rules if isinstance(rules, dict) else None)
        for repo, reason in rows.drop_duplicates("repo").itertuples(index=False):
            out.append({"tenant_id": tenant_id, "repo": repo, "reason": reason,
                        "calibration": lifecycle["calibration"]["method"]})
    return out


def run(trainer: Trainer, do_apply: bool, rows: int = ROWS) -> list[dict]:
    done = []
    for d in due(trainer.db):
        if not do_apply:
            done.append({**d, "state": "would train"})
            continue
        try:
            job = trainer.submit(REPO, rows, repo=d["repo"], tenant_id=d["tenant_id"], calibration=d["calibration"],
                                 wait=True)
            done.append({**d, "state": job.state, "job": job.id, "error": job.error,
                         "registered": (job.result or {}).get("registered")})
        except ValueError as err:                      # refused: a free plan, a bad setting
            done.append({**d, "state": "refused", "error": str(err)})
    return done


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--apply", action="store_true", help="train; without it, only list what is due")
    args = ap.parse_args(argv)
    done = run(Trainer(), args.apply)
    for d in done:
        print(json.dumps(d, default=str))
    failed = [d for d in done if d["state"] == "failed"]
    print(json.dumps({"applied": args.apply, "due": len(done), "failed": len(failed)}))
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
