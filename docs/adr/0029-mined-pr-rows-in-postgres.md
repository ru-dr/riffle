# 0029: Keep mined PR rows in Postgres, for training and for the scorer's history

- **Date:** 2026-11-28
- **Status:** Proposed
- **Owners:** #9 Inference and #2 Training, with #10 Deployment & CI/CD (to confirm, see Open)

## Context

The trainer service (`services/trainer`, branch `scorer/inference-and-trainer`) trains the outcome model from a Postgres table of mined PR rows, `mined_prs`, defined in `services/trainer/schema.sql` with the 210 columns of `contracts/mined_dataset.schema.json`. The scorer needs the same kind of rows: a repo's earlier PRs, from which it builds the 23 history features (ADR 0027). ADR 0027 left open where those rows live, and the scorer read Parquet files from the `snapshots` bucket that nothing writes. `schema.sql` has no `tenant_id` and no row-level security, while ADR 0025 requires every table to carry `tenant_id` under forced row-level security. The migrations in `infra/db/migrations` did not create the table.

## Decision

- **`mined_prs` is created by the migration `infra/db/migrations/20261129000001_mined_prs.sql`**, with the columns of `services/trainer/schema.sql` (every name quoted) plus `mined_pr_id` (identity key), `tenant_id` and `inserted_at`.
- **One row per tenant, repo and PR** (`UNIQUE NULLS NOT DISTINCT (tenant_id, repo, pr_number)`).
- **Tenant isolation:**
  - `tenant_id` null is the public training corpus. Every service may read it; only an admin load writes it.
  - A tenant's own PRs carry its `tenant_id` and are visible only with `app.tenant_id` set to it. They are deleted with the tenant.
  - Services get `SELECT, INSERT, UPDATE` (post-merge labels and `observed_through` move forward), never `DELETE`.
- **The scorer reads history from `mined_prs`:** the repo's PRs from the last 365 days, the trainer's `RIFFLE_HISTORY_DAYS`, with the tenant's row preferred when the corpus has the same PR (`services/scorer/scorer/history.py`). The scorer loses its access to the `snapshots` bucket and the tenant key.
- **The table follows the contract:** `contracts/tests/test_mined_prs_table.py` fails if a contract column is missing from the table, the table has a miner column the contract lacks, or a column's type cannot hold the contract's values.

## Options not taken

| Option | Why not |
| --- | --- |
| `schema.sql` as written, without `tenant_id` | Tenant PRs would not be isolated (ADR 0025) |
| Parquet files per tenant in the `snapshots` bucket for the scorer's history | A second copy of the same rows, kept in step by a writer nobody has built; the trainer reads Postgres |
| A separate database for the corpus | Two places to load and to join; row-level security already separates the corpus from tenant rows |

## Consequences

- The trainer reads the corpus with no change, since `tenant_id` null rows are visible without `app.tenant_id`. **A repo run must set `app.tenant_id`** to see that tenant's PRs (a change in `services/trainer/riffle_trainer/db.py`). `services/trainer/schema.sql` should point to the migration as the source.
- Writers to build: the corpus load (from the team store, ADR 0015), the pr-miner when a PR closes, the install backfill (ADR 0025) and the outcome labeller.
- Global training on tenant rows needs ADR 0024's `outcome_sharing` rule and a role that can read across tenants; until then global training uses the corpus only.
- `infra/terraform/envs/staging/09-identity.tf`: the scorer no longer has the `snapshots` bucket or `tenant_kek`.
- Invariants: point-in-time scoring is unchanged (`build_features` counts only PRs closed before the PR opened); nothing leaves the installation.

## Revisit if

- The table outgrows one Postgres instance, or history queries slow scoring.
- The miner's columns are versioned in a way that one table per contract version is needed.

## Open

- Owners: a proposal; confirm them.
- Who loads the public corpus, and how often.
- How a tenant's PR rows reach the table: the pr-miner at close, the labeller, or both.
