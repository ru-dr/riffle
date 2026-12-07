# pr-miner

Consumes `PrEvent` messages from Pub/Sub, mines each open PR with the repo miner's own code and publishes one
`PrFeatures` message (a `mined_dataset` row) for the scorer. Idempotent on `delivery_id`; fails open (a PR that
cannot be mined stays unranked). By default no LLM is called and no diff leaves the installation; an account that
opts in to external enrichment (see below) gets the batch miner's LLM flags and OSV lookups. The same image runs the
history backfill, which mines a newly enabled repo's recent closed PRs into `mined_prs` and rescores its open PRs.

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
admin) to also run the backfill's Postgres tests against the migrations.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `PUBSUB_PROJECT_ID` | none (required) | GCP project of the Pub/Sub topics |
| `SUBSCRIPTION_PR_MINER_PR_EVENTS` | none (required, service) | Subscription to `pr-events` |
| `TOPIC_PR_FEATURES` | none (required, service) | Topic the `PrFeatures` messages go to |
| `TOPIC_PR_EVENTS` | `pr-events` | Topic the backfill's rescore events go to |
| `GITHUB_APP_ID` | none (required) | The GitHub App's numeric id |
| `GITHUB_APP_PRIVATE_KEY` | none (required) | The App's PEM private key |
| `RIFFLE_DB_DSN` | none (required, backfill) | Postgres login with `riffle_app` and `riffle_lifecycle` |
| `BUCKET_SNAPSHOTS` | unset | Bucket for repo histories handed from the backfill to the service; unset, none are shared |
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
