Everything Riffle stores stays in the installation's own Google Cloud
project: Cloud SQL (Postgres), Cloud Storage buckets, Pub/Sub, Memorystore
(Redis) and KMS. Nothing is sent outside it unless the operator turns
something on. This page lists what is kept, for how long, and what is not
built yet.

## What is stored

### Postgres

Every table carries `tenant_id` (the GitHub installation id) and has
row-level security forced on it: a service sees only the tenant it set for
the transaction (`infra/db/migrations`). In `mined_prs`, rows with no tenant
are the public training corpus.

| Table | What it holds |
| --- | --- |
| `tenants`, `repos` | The installation's account login and type, its status, plan and AI summary switch; its repositories and whether each is ranked |
| `score_results` | One row per score: PR number, head commit, score, band, model version, the features the scorer used, or the reason it is unranked |
| `explanations` | The SHAP reasons for a score and, only if someone asked for one, the AI summary and checklist |
| `mined_prs` | One row per mined PR, the model's training and history rows: features and labels, including author fields such as `author_email` |
| `outcome_prs` | For each closed PR: title, merge commit, its own commits and changed file paths, and its labels so far |
| `tenant_settings`, `repo_settings` | Settings edited on the dashboard; each `.github/riffle.yml` as last read, with its error if invalid |
| `model_health`, `repo_backfills`, `retrain_requests` | Daily model health, backfill progress, "Retrain now" requests |
| `tenant_keys` | Each tenant's data key, wrapped by KMS (below) |

### Buckets

| Bucket | What it holds | Lifecycle |
| --- | --- | --- |
| `score-log` | Every score with the features the scorer saw, Parquet per tenant and day, encrypted per tenant | Moved to Nearline after 90 days; never deleted |
| `models` | Model artifacts from MLflow | Versioned; an old version is deleted 30 days after it is replaced, or once 5 newer ones exist |
| `snapshots` | Training snapshots and backfill output | Moved to Nearline after 30 days; never deleted |
| `loki` | Log chunks | Loki keeps 30 days (`log_retention_days`); the bucket deletes after 31 |
| `tempo` | Traces | Tempo keeps 14 days (`trace_retention_days`); the bucket deletes after 15 |

Every bucket has public access prevention enforced and keeps a deleted
object restorable for 7 days (`infra/terraform/modules/storage-buckets`).

### Everything else

| Where | Kept for |
| --- | --- |
| Cloud SQL backups | 7 daily backups, and 7 days of transaction log for point-in-time recovery |
| Pub/Sub messages not yet handled | 7 days |
| Dead-letter hold subscriptions | 7 days (`infra/pubsub/topics.json`) |
| Redis | Delivery ids, so a webhook is published once |
| Repository clones (pr-miner, outcome labeller, backfill) | The pod's own scratch disk (`emptyDir`), gone when the pod goes |

### Encryption of the score log

Each tenant has its own random 32-byte AES key. KMS key `tenant-kek`
(rotated every 90 days by default) wraps it, bound to the tenant id, and the
wrapped key is a row in `tenant_keys`. The score-log writer encrypts each file
with AES-256-GCM, bound to the file's path, so a file moved to another tenant
does not decrypt. The plain key lives only in memory, for 10 minutes by
default (ADR 0028, `services/scorelog-writer`). Other tables and buckets use
Google's default encryption at rest.

## Retention

The dashboard shows the last 30 days on the Free plan and 365 on Pro
(`plan_entitlements.history_days`). That limits what is shown; it does not
delete anything. No job deletes rows or files by age, so apart from the
bucket lifecycles above, data is kept until it is deleted by hand.

`org_config` already has the settings for it, but no service reads them:

| Setting | Default | Status |
| --- | --- | --- |
| `organization.data_retention.retention_days` | `365` (30 to 730) | Not enforced |
| `audit.retention_days` | `365` (30 to 1095) | Not enforced; there is no audit log table yet |

## Diff storage (off by default)

Riffle does not store diffs. The pr-miner clones the repository to compute
a PR's features, keeps only the features, and the clone is lost with the
pod. The dashboard's diff view reads the
diff from GitHub with the signed-in user's own token each time. The
explainer reads a capped, redacted diff only to write an AI summary; it
stores the summary, not the diff.

`organization.data_retention.store_diffs` (default `false`) is in the
contract for keeping full diffs, but nothing reads it, so turning it on has
no effect today.

## Outcome sharing (off by default)

`organization.outcome_sharing.enabled` (default `false`) is meant to let an
organisation share anonymised feature vectors and outcomes, never code, diffs
or identities, to improve the global model. Nothing reads it and there is no
sharing path: a tenant's rows are read only as that tenant, under row-level
security, by its own scoring, dashboard and repository training run, and by
the daily model-health job, which reads each tenant's scored pull requests as
that tenant and pools their outcomes into one live-skill figure for the global
model. That figure is stored in the installation's own MLflow; nothing leaves
the installation. The global model is trained on the public corpus.

## What can leave the installation

Each of these is off until the operator turns it on:

| What | Sent where | Switch |
| --- | --- | --- |
| AI summary | The PR's title, file list and up to 12,000 characters of redacted patches, to the LLM provider, when someone clicks "Ask AI" | `LLM_ENABLED`, and each installation's "Ask AI button on PR pages" setting (Settings, AI review). See [LLM providers](/docs/integrations/llm-providers) |
| Error tracking | An error and its stack, the environment and release; no request bodies, variables or PR content | `SENTRY_DSN` (`infra/README.md`, "Error tracking") |
| Alerts | Alert text about the services, no PR content | The alert channels in [Notifications](/docs/integrations/notifications) |

What Riffle writes to GitHub is the check run with the PR's band and, if an
owner turns it on, one comment with the same band and a link to the dashboard;
in shadow or off mode, nothing. See [GitHub App](/docs/integrations/github).

## Deleting a tenant's data

When an installation is uninstalled, its tenant is marked `deleting`
(`services/app/worker/installations.ts`). No new data key is made for it
from then on, so if it had none yet its score log rows are dropped. Its rows
are kept, and installing again makes it active with its data intact.

The dashboard tells the user the data is deleted 30 days after the
uninstall. **That deletion is not built:** no job removes a `deleting`
tenant yet. To delete a tenant by hand today, delete its row from `tenants`
as a database administrator. Every table references `tenants` with
`ON DELETE CASCADE` (directly or through `repos`), so its rows and its data key go with it, and without
the key its score log files cannot be decrypted (ADR 0028). Its files stay in
the `score-log` bucket under `score_log/tenant=<id>/` until removed, and
Cloud SQL backups keep the rows until they expire after 7 days.
