# 0040: Backfill a repo's closed PRs into mined_prs when it is enabled

- **Date:** 2026-12-04
- **Status:** Accepted
- **Owners:** #9 Inference and #2 Training

## Context

A new installation starts with no tenant rows in `mined_prs`. Ranking bands need `rank_bands.min_scored_prs` scored PRs per repo, repo models (`riffle-outcome-{owner}-{repo}@champion`, ADR 0029 and 0030) train on the tenant's rows, and the scorer reads a repo's history from `mined_prs`. Nothing writes tenant rows today: the outcome labeller only updates rows that exist (ADR 0033), and the pr-miner publishes open-PR rows without storing them (ADR 0027). A repo turned back on in Settings keeps its open PRs at `repo_disabled` until a new PR event arrives. The `tenant-workflow` identity (Terraform `09-identity.tf`) already has the GitHub App key and a `riffle_app` database login for "history backfill" (ADR 0025), but no code uses it.

## Decision

- **A queue table, `repo_backfills`** (migration `infra/db/migrations/20261211000001_repo_backfills.sql`): one row per tenant and repo, `status` `pending | running | done | failed`, `attempts`, `not_before`, `rows_written`, `rescored`, `error`. Forced row-level security like every table; `riffle_app` may select, insert and update.
- **Requests are written by a trigger on `repos`**: a repo inserted enabled (install, `installation_repositories.added`) or switched from off to on (the Settings toggle) gets its row set to `pending`. The installation worker and the dashboard need no change. A backfill job also queues any enabled repo with no row, which covers repos that existed before the migration.
- **The consumer is a CronJob, `repo-backfill`** (`infra/k8s/platform/backfill`, code in `services/pr-miner/pr_miner/backfill.py`), in `riffle-workers`, every 5 minutes with `concurrencyPolicy: Forbid`, running the pr-miner image as `python -m pr_miner backfill` under the `tenant-workflow` service account (App key from `tenant-workflow-secrets`, Cloud SQL Proxy sidecar). It lists active tenants through `riffle_lifecycle` (granted to the tenant-workflow login in `grants.sql`) and claims requests per tenant with `app.tenant_id` set.
- **The rows are the batch miner's**: `mine_repo.mine_repo()` in window mode on a clone made with the installation token: closed PRs created in the last `BACKFILL_DAYS` (default 90), at most `BACKFILL_MAX_PRS` (default 500), merge-outcome labels on, LLM, Semgrep, OSV and SZZ off. Nothing in the miner is forked and nothing is repository-specific.
- **Idempotent**: rows are upserted on `mined_prs_one_row_per_pr` and only move forward (`observed_through`); re-enabling mines again without duplicating. Rows that break `mined_dataset` are skipped and logged.
- **Rate limits**: one repo at a time cluster-wide; the job reads `/rate_limit` first and defers a request (`not_before` = reset) when fewer than `BACKFILL_RATE_RESERVE` (default 1500) core requests are left, so the live pr-miner and labeller keep their share; the miner's own client waits out primary and secondary limits. The installation token is refreshed during long runs: the miner's API client formats the token on each request and gets the current one, and the clone's git header is rewritten every 20 minutes.
- **Fail open**: a failure is retried up to 3 times with backoff (5 minutes, 30 minutes), then `failed`; a repo GitHub no longer serves (404, 410, 451) fails at once. Open PRs are rescored even when mining failed. Scoring never waits on a backfill. A `running` request older than 4 hours (a killed pod) is claimed again.
- **Fair shares**: tenants take turns, one request each per round; a run stops claiming after `BACKFILL_BUDGET_SECONDS` (default 3 hours).
- **Rescore on enable**: when a request finishes (or fails), the job publishes one `PrEvent` per open PR (action `synchronize`, the PR at its current head) to `pr-events`, with `delivery_id` `rescan-<tenant>-<repo_id>-<requested epoch>:<pr>`, so the scorer's idempotency on `delivery_id` holds for job retries.
- **Retraining** needs no change: model-health counts new outcomes in `mined_prs` since the last training, so backfilled rows make a scored repo due for `retrain-models` (ADR 0037).

## Options not taken

| Option | Why not |
| --- | --- |
| A Pub/Sub topic written by the installation worker and the dashboard | A Terraform topic, two publishers and app changes, for what a trigger does in the same transaction |
| Backfill inside the pr-miner Deployment | A mine can take an hour; it would hold a live worker and its ack deadline |
| Argo Workflows (ADR 0032) | Not installed yet |

## Consequences

- Terraform: `tenant-workflow` must publish to `pr-events` (rescore).
- The pr-miner's `history.partial.jsonl` state is still not written: the job's clone lives in its own `emptyDir`. The scorer's history comes from `mined_prs`, so only the pr-miner's repo-wide columns stay null (ADR 0027 Open).
- Invariants: the LLM is not called; nothing leaves the installation; rows are point-in-time as in batch.

## Open

- Whether 90 days / 500 PRs is the right default per plan.
- Showing backfill progress on the dashboard.
