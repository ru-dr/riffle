# 0049: Purge an uninstalled tenant's data 30 days after the uninstall

- **Date:** 2026-12-07
- **Status:** Accepted
- **Owners:** #10 Deployment & CI/CD, with #8 GitHub App

## Context

When the App is uninstalled, the installation worker marks the tenant `deleting` (ADR 0032), and the dashboard tells the account its data is deleted after 30 days. Nothing deleted it. A tenant's data is spread over Postgres (every table keyed by `tenant_id`), the encrypted score log (`score_log/tenant=<id>/`), the pr-miner's repo histories (`pr-miner-history/<id>/`) and per-repository models and runs in MLflow. GitHub gives a reinstall a new installation id, so an account installed again is a new tenant.

## Decision

- Migration `20261217000001_tenant_purge.sql`: `tenants.deleting_since`, set and cleared by a trigger whenever `status` enters or leaves `deleting`, and a role `riffle_tenant_purge` whose policies allow deleting only tenants `deleting` for 30 days or more.
- `python -m pr_miner purge [--apply]` (`services/pr-miner/pr_miner/purge.py`): for each due tenant, in one transaction, deletes the `tenants` row (the rest cascades), the score log prefix, the repo histories, the per-repo registered models (kept if another installation of the same account still uses them) and soft-deletes their MLflow runs. Without `--apply` it reports only.
- The CronJob `tenant-purge` (`infra/k8s/platform/tenant-purge`, daily 03:30 UTC) runs it as its own Google account and Postgres login, which has `riffle_tenant_purge` and never `riffle_app`.
- Any failure rolls back that tenant; the next run starts it again. Every step is idempotent.

## Options not taken

| Option | Why not |
| --- | --- |
| Delete at uninstall | An accidental uninstall would lose everything; the 30 days were already promised |
| Run the purge as `riffle_app` with row-level security | It would need every tenant's id in turn and could delete any tenant; a dedicated role lets Postgres enforce the 30 days |
| A step in the tenant workflow (ADR 0032) | The workflow reacts to events; deletion is due on a date, which a daily job fits |

## Consequences

- Logs in Loki, Pub/Sub messages and Redis delivery ids are not deleted; they expire on their own.
- The global model is trained on the public data release, not on tenants' rows, so it is left as is.
- On dev the CronJob is suspended until its image tag is a pr-miner build that has `purge`.

## Revisit if

- The 30 days change, or an account asks for deletion before they pass.
- Outcome sharing (opt-in) starts sending a tenant's data into the global model's training data.
