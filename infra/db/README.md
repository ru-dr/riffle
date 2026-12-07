# db

Postgres schema as plain SQL migrations, applied by [dbmate](https://github.com/amacneil/dbmate): locally by
`make up`, in the cluster by the `db-migrate` Job on every Argo CD sync.

Tables: `tenants`, `repos`, `tenant_settings`, `mined_prs`, `tenant_keys`, `score_results`, `explanations`,
`model_health`, `outcome_prs`, `repo_backfills`, `retrain_requests`, `repo_settings` (each `.github/riffle.yml`), `tenant_secrets` (an account's own LLM key, KMS-encrypted); the view `plan_entitlements` holds what each plan
(`free`, `pro`) gets. Set a plan by hand: `UPDATE tenants SET plan = 'pro' WHERE tenant_id = '<installation id>';`

## Rules

- Every table has `tenant_id` and forced row-level security (`tenant_id = riffle_current_tenant()`); a service sets
  `SET app.tenant_id = '<installation id>'` per transaction and sees nothing without it.
- Services log in as members of `riffle_app` (never a superuser); lifecycle jobs also get `riffle_lifecycle`;
  people get `riffle_readonly` through `db_people` in Terraform.
- `score_results` is append-only; `delivery_id` makes scoring idempotent. Null means "not ranked", never 0.
- Writes that change an installation's open queue (a score, or `closed_at` set on `outcome_prs`/`mined_prs` for a PR
  scored in the last 60 days) send `pg_notify('queue_changed', {tenant, repo, pr, kind})`: ids only, for the
  dashboard's live queue. Rows without a tenant say nothing.

## Adding a migration

Name it `<UTC timestamp>_<what>.sql` with one `-- migrate:up` and one `-- migrate:down` section, and add it to
`infra/k8s/platform/db-migrate/kustomization.yaml`. Never edit a migration that has run anywhere shared.
