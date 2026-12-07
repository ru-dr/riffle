# pr-miner

Consumes `PrEvent` messages from Pub/Sub, mines each open PR with the repo miner's own code and publishes one
`PrFeatures` message (a `mined_dataset` row) for the scorer. Idempotent on `delivery_id`; fails open (a PR that
cannot be mined stays unranked). By default no LLM is called and no diff leaves the installation; an account that
opts in to external enrichment (see below) gets the batch miner's LLM flags and OSV lookups. The same image runs the
history backfill, which mines a newly enabled repo's recent closed PRs into `mined_prs` and rescores its open PRs,
and the tenant purge, which deletes uninstalled installations' data 30 days after the uninstall.

## Run locally

From the repo root (the service imports the miner from `pipelines/ingestion/repo_miner`):

```bash
pip install -r services/pr-miner/requirements.txt
export PYTHONPATH=services/pr-miner:pipelines/ingestion/repo_miner
export PUBSUB_PROJECT_ID=example-project
export SUBSCRIPTION_PR_MINER_PR_EVENTS=pr-miner-pr-events TOPIC_PR_FEATURES=pr-features
export GITHUB_APP_ID=123456 GITHUB_APP_PRIVATE_KEY="$(cat app-private-key.pem)"
python -m pr_miner              # the service: health on :8080, metrics on :9090
python -m pr_miner backfill     # one pass of the history backfill (also needs RIFFLE_DB_DSN)
python -m pr_miner purge        # dry run of the tenant purge: reports, deletes nothing
python -m pr_miner purge --apply

docker build -f services/pr-miner/Dockerfile -t riffle-pr-miner .    # image, from the repo root
```

## External enrichment (opt-in per account)

Off by default. An owner turns it on in the dashboard (Settings > External enrichment); it is stored in
`tenant_settings.rules` as org_rules `model.enrichment`. Then each PR in the miner's LLM scope (outside contributors,
non-trivial diffs, as in batch) has its diff sent to an LLM, with secrets redacted, and its dependency changes to
OSV.dev. Semgrep never runs live. The message says `enrichment` and `llm_status` (`off`, `skipped`, `empty`, `ok`,
`fail`). A failed or slow call never holds a PR back: its LLM columns stay null, `llm_status` is `fail`, and the
scorer uses the git-only model (`riffle-outcome-setup-g-gitonly`) instead of the enriched one.

| Setting | Meaning |
| --- | --- |
| `RIFFLE_DB_DSN` | Read each account's opt-in and stored key; unset: every account is off |
| `HOSTED_LLM_BACKEND` | `gonka` (default; signed requests) or `api` (a broker with a plain key) |
| `GONKA_PRIVATE_KEY`, `GONKA_ADDRESS` | Riffle's Gonka account (platform secret); `GONKA_SOURCE_URL`, `GONKA_ENDPOINT` optional |
| `HOSTED_LLM_BASE_URL`, `HOSTED_LLM_API_KEY` | With `HOSTED_LLM_BACKEND=api`, e.g. `https://proxy.gonkabroker.com/v1` |
| `HOSTED_LLM_MODEL` | Default `Qwen/Qwen3-235B-A22B-Instruct-2507-FP8` |

An account's own endpoint key is stored in `tenant_secrets`, encrypted with KMS (`TENANT_KEK_ID`, the tenant id
and name as associated data). The dashboard's service account needs only encrypt on that key, the pr-miner's only
decrypt. Keys are never logged. Settings that cannot be read count as off.

In the cluster (`infra/k8s/apps/24-pr-miner.yaml`) the pr-miner logs in to Postgres as `riffle_app` to read the
opt-in, and reads Riffle's Gonka account from the optional Secret `pr-miner-enrichment`. That Secret exists only
once `riffle-<env>-gonka-private-key` and `riffle-<env>-gonka-address` have versions and
`infra/k8s/platform/secrets/enrichment-secrets.yaml` is enabled; until then hosted enrichment stays off, and an
account's own endpoint still works. The scorer's git-only model name is `MODEL_NAME_GITONLY`
(`riffle-outcome-setup-g-gitonly`).

## Test

```bash
cd services/pr-miner && pip install -r requirements.txt -r requirements-dev.txt && python -m pytest tests -q
```

No network: a bare git repo stands in for GitHub. Set `PR_MINER_TEST_DATABASE_URL` (an empty Postgres, as an
admin) to also run the backfill's and the purge's Postgres tests against the migrations.

## Tenant purge

The dashboard tells an uninstalled account that its data is deleted 30 days after the uninstall. The installation
worker marks the tenant `deleting`, and a trigger stamps `tenants.deleting_since`; a `created` or `unsuspend` event
sets it back to `active` and clears the stamp. The `tenant-purge` CronJob (`infra/k8s/platform/tenant-purge`, daily
03:30 UTC) runs `purge --apply`. For each tenant still `deleting` 30 or more days after that stamp, it does the
following in one transaction:

| What | Where | How |
| --- | --- | --- |
| Every Postgres row of the tenant | `tenants` and, by `ON DELETE CASCADE`, `repos`, `repo_backfills`, `repo_settings`, `score_results`, `explanations`, `tenant_keys`, `tenant_settings`, `model_health`, `mined_prs`, `outcome_prs`, `retrain_requests` | Deleted |
| The encrypted score log | `score_log/tenant=<id>/` in `BUCKET_SCORE_LOG` | Deleted. With the data key gone from `tenant_keys`, no copy left behind can be decrypted |
| pr-miner repo histories | `pr-miner-history/<id>/` in `BUCKET_SNAPSHOTS` | Deleted |
| Per-repo models | MLflow `riffle-outcome-{owner}-{repo}` for each repo in `repos`, `score_results` or `model_health` | Registered model deleted. Kept if another installation of the same account still uses it: GitHub gives a reinstall a new installation id |
| The training runs of those models | MLflow runs tagged `scope=repo`, `repo=<owner/name>` | Soft-deleted. The weekly `mlflow-gc` removes them and their artifacts in the models bucket 30 days later |

The tenant's row is deleted first and stays locked until the commit. A failure anywhere rolls it back, and the next
run starts that tenant again (every step is idempotent). A tenant installed again before its row is deleted is
kept. The job exits 1 if any tenant failed.

It does not remove these, which expire on their own: logs in Loki (`log_retention_days`), Pub/Sub messages (7 days
at most), and Redis delivery ids (TTL). The global model is trained on the data release (`releases/` in the snapshots bucket),
not on a tenant's rows, so it is left as is.

The purge logs in as its own user, `riffle-<env>-tenant-purge`, which has only `riffle_tenant_purge` and never
`riffle_app`. That role can read every tenant's status and account login, can read the repo names only of tenants
that are due, and can delete only tenants that are due. Postgres enforces the 30 days too, so a wrong flag cannot
delete a tenant early.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `PUBSUB_PROJECT_ID` | none (required) | GCP project of the Pub/Sub topics |
| `SUBSCRIPTION_PR_MINER_PR_EVENTS` | none (required, service) | Subscription to `pr-events` |
| `TOPIC_PR_FEATURES` | none (required, service) | Topic the `PrFeatures` messages go to |
| `TOPIC_PR_EVENTS` | `pr-events` | Topic the backfill's rescore events go to |
| `GITHUB_APP_ID` | none (required) | The GitHub App's numeric id |
| `GITHUB_APP_PRIVATE_KEY` | none (required) | The App's PEM private key |
| `RIFFLE_DB_DSN` | none (required, backfill and purge) | Postgres login: `riffle_app` and `riffle_lifecycle` for the backfill, `riffle_tenant_purge` only for the purge |
| `BUCKET_SNAPSHOTS` | unset | Bucket for repo histories handed from the backfill to the service; unset, none are shared. Required by `purge --apply` |
| `BUCKET_SCORE_LOG` | unset | The score log bucket; required by `purge --apply` |
| `MLFLOW_TRACKING_URI` | unset | MLflow, for the purge's model deletion; required by `purge --apply` |
| `MLFLOW_EXPERIMENT` | `riffle-outcome` | Experiment the trainer logs repo runs to (purge) |
| `RIFFLE_MODEL_TEMPLATE` | `riffle-outcome-{owner}-{repo}` | Per-repo model name, as the scorer and the trainer build it (purge) |
| `CACHE_DIR` | `/tmp/pr-miner` | Repo clones, miner state and published messages |
| `CONTRACTS_DIR` | found next to the package or in the checkout | Directory of the JSON Schemas |
| `WORKERS` | `2` | Messages handled at once |
| `TENANT_MAX_IN_FLIGHT` | `1` | Messages of one tenant at once; more are nacked and redelivered |
| `MINER_GIT_WORKERS` | `2` | The miner's parallel git work |
| `OPEN_PR_LIMIT` | `200` | Above this many open PRs, the concurrency columns are null |
| `HEALTH_PORT` | `8080` | `/healthz` and `/readyz` |
| `METRICS_PORT` | `9090` | Prometheus metrics |
| `LOG_LEVEL` | `INFO` | JSON logs on stdout |
| `BACKFILL_DAYS` | `90` | How far back the backfill mines closed PRs |
| `BACKFILL_MAX_PRS` | `500` | At most this many PRs per repo |
| `BACKFILL_RATE_RESERVE` | `1500` | GitHub core requests kept for the live service |
| `BACKFILL_BUDGET_SECONDS` | `10800` | The backfill stops claiming requests after this |
| `SENTRY_DSN` | unset | Optional error tracking (Sentry or self-hosted GlitchTip); off unless set. Sends only the error and its stack: no request bodies, local variables, breadcrumbs or PR content |
| `SENTRY_ENVIRONMENT` | unset | Environment reported with errors (the chart sets `staging` or `prod`) |
| `RIFFLE_RELEASE` | unset (`IMAGE_TAG` if set) | Release reported with errors; the chart sets it to the image tag |
