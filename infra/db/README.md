# db

Postgres tables shared by the services, as plain SQL migrations applied by
[dbmate](https://github.com/amacneil/dbmate). Plain SQL keeps them independent of the
services' languages (Go, Python, TypeScript). On GCP they run against Cloud SQL as a
Kubernetes Job before each deploy.

| Table | Holds | Key |
| --- | --- | --- |
| `tenants` | One row per GitHub App installation, with its status (active, suspended, deleting) and its `plan` (`free`, the default, or `pro`) | `tenant_id` (the installation id) |
| `repos` | The repositories each installation gave access to, and `enabled`: ranking on or off, set on the dashboard's Settings page (off: the repo's PRs are scored and shown unranked, `repo_disabled`) | `tenant_id`, `repo_id` |
| `tenant_settings` | An installation's settings as an `org_config` document (ranking mode, band cut-offs, minimum scored PRs), saved on the dashboard by an admin, with who saved them and when (ADR 0036). No row: the defaults. The dashboard may insert and update its own tenant's row, never delete it. Beside it, `rules`: the tenant's `org_rules` document, today the `model.lifecycle` block the lifecycle jobs read (migration `20261208000001`, ADR 0037); null is every default | `tenant_id` |
| `mined_prs` | One row per mined PR (the miner's 210 columns, `contracts/mined_dataset.schema.json`): what the trainer trains on and the scorer builds history from (ADR 0029). `tenant_id` null is the public corpus, readable by every service; a tenant's rows only by that tenant | `mined_pr_id`; one row per tenant, repo and PR |
| `tenant_keys` | Each tenant's data key, wrapped by KMS `tenant-kek`; encrypts its files (ADR 0028). Services may read and insert, never change; people cannot read it | `tenant_id` |
| `score_results` | One row per score: the outcome probabilities, `rank_score` and band, model and miner versions; append-only. `features` stays null: the model's inputs go to the score log in object storage, not Postgres (ADR 0024) | `delivery_id` |
| `model_health` | One row per tenant, day, repo and serving model version from the daily health job (`pipelines/training/outcome/health.py`, ADR 0037): drift (PSI of the predicted outcomes and the top inputs), live skill and calibration error on known outcomes, `status` (`ok`, `warn`, `drift`, `insufficient_data`), and the retrain and rollback that follow. Null is not measured, never 0 | `tenant_id`, `day`, `repo`, `model_version` |
| `repo_backfills` | One history-backfill request per tenant and repo (ADR 0040): `pending`, `running`, `done` or `failed`, with attempts, rows written and PRs rescored. A trigger on `repos` sets it to `pending` when a repo is inserted enabled or switched on; the `repo-backfill` CronJob (`python -m pr_miner backfill`) claims it. Services may select, insert and update their own tenant's rows (migration `20261211000001`) | `tenant_id`, `repo_id` |
| `retrain_requests` | "Retrain now" requests from the dashboard's Model section (ADR 0043): one row per request for one repo's own model, `pending`, `running`, `done`, `failed` or `refused`, with who asked, when, the version registered and a short error. At most one open (`pending` or `running`) request per repo (a partial unique index). The dashboard (`riffle_app`) may select and insert its own tenant's rows; only the retrain job's role `riffle_retrain_worker` (granted to the trainer login) may update them (migration `20261212000001`) | `id` |
| `repo_settings` | Each `.github/riffle.yml` the app worker read (the org's and each repo's), with its parsed document, when it was read and, when invalid, the error; the last valid version stays in force (migration `20261213000001`) | `tenant_id`, `full_name` |
| `global_model_health` | The global model's daily health from the health job (ADR 0047): pooled drift (`outcome_psi`, `input_psi`), the PRs and tenants it was measured on, `status` and whether a global retrain is due (`retrain_due`, `retrain_reason`); `dispatched_at` and `dispatched_job` record the one `global-training` Job the hourly dispatcher started for a due row. A platform table of aggregates: no `tenant_id` and no row-level security, the one exception to the rule below. `riffle_lifecycle` may select, insert and update it (migration `20261215000001`) | `day`, `model_version` |
| `tenant_secrets` | An account's own LLM key for external enrichment (Settings, AI enrichment), encrypted with KMS `tenant-kek`; the dashboard writes it, the pr-miner and the explainer decrypt it per request. Never the key in plain text (migration `20261216000001`) | `tenant_id` |

`plan_entitlements` is a view of constants, not a table: what each plan gets, the one place the
scorer, the trainer and the dashboard read it from (migration `20261204000001`).

| Plan | `repo_model` (the repo's own model) | `max_repos` ranked | `history_days` on the dashboard |
| --- | --- | --- | --- |
| `free` | no: the global model | 5 of the repos turned on: those that had a PR ranked first, then the earliest added; the others are unranked with `plan_limit` | 30 |
| `pro` | yes | no limit | 365 |

There is no billing yet. An admin sets a plan by hand (services pick it up within minutes):

```sql
UPDATE tenants SET plan = 'pro' WHERE tenant_id = '<installation id>';
```

Billing (Stripe) will own the column later. Changing an entitlement is a new migration that
replaces the view.

## Invariants

- **Every table carries `tenant_id` and has forced row-level security** (ADR 0025), except
  `global_model_health`, which holds platform-wide aggregates only. The
  policy is `tenant_id = riffle_current_tenant()` for reads and writes. A service sets the
  tenant per transaction with `SET app.tenant_id = '<installation id>'`; with nothing set it
  sees no row and can write none.
- **Services connect as a login in the role `riffle_app`**, which cannot bypass row-level
  security and owns nothing. The migration creates the role if it is missing; Terraform
  creates the login and grants it the role. Never connect a service as a superuser: a
  superuser skips every policy.
- **The lifecycle jobs also get `riffle_lifecycle`** (the `retrain` and `trainer` logins, ADR 0037): it may
  list the active rows of `tenants`, so a daily job can visit each tenant in turn, and nothing else. Each
  tenant's rows are still read with `app.tenant_id` set.
- **People get `riffle_readonly`**, never a write role: it reads every table and is still
  bound by row-level security (`SET app.tenant_id` first). It is granted through `db_people`
  in Terraform (`database_roles = ["riffle_readonly"]`), after the migration that creates it
  has run.
- **`score_results` is append-only for services** (no `UPDATE` or `DELETE` grant). A rescore
  is a new delivery and a new row. Its key, `delivery_id`, makes scoring idempotent.
- **A score is either ranked or unranked with a reason, never half.** `rank_score`,
  `rank_band` and `model_version` are all set, or `rank_score` and `rank_band` are null with
  `unranked_reason` set (fail open). Null means "not ranked", never 0. `risk_score` stays null
  until a `label_bad` model is served (migration `20261127000002`).
- **Writes that change an installation's open queue send `pg_notify('queue_changed', ...)`** (migration
  `20261214000001`): a score, or `closed_at` set on `outcome_prs`/`mined_prs` for a PR scored in the last 60 days.
  The payload is ids only (`tenant`, `repo`, `pr`, `kind`), for the dashboard's live queue; rows without a tenant
  say nothing.

## Adding a migration

Name it `<UTC timestamp>_<what_it_does>.sql` (for example `20261201120000_outcomes.sql`),
with one `-- migrate:up` and one `-- migrate:down` section. Never edit a migration that has
run anywhere shared; add a new one. A new table needs `tenant_id`, `ENABLE` and `FORCE ROW
LEVEL SECURITY` and the `tenant_isolation` policy.
