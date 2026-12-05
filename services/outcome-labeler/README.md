# outcome-labeler

Reads `OutcomeEvent` messages (`contracts/outcome_event.schema.json`: `pr_closed`, `pr_reopened`,
`push`, `check_suite`) from a Pub/Sub subscription, reads GitHub as the App, and writes what happened
to each tenant's PRs (merged, reverted, hotfixed, broke CI) into the label columns of `mined_prs`,
keeping its own state in `outcome_prs`. Labels are computed with the repo miner's own code, so they
mean what they meant in training; an unobserved label stays null. Every query runs under the
event's tenant (row-level security).

## Run locally

Needs Postgres with the migrations from `infra/db/migrations` applied.

```bash
cd services/outcome-labeler
pip install -r requirements.txt
export PUBSUB_PROJECT_ID=example-project
export SUBSCRIPTION_OUTCOME_LABELER_OUTCOME_EVENTS=outcome-labeler-outcome-events
export GITHUB_APP_ID=123456
export GITHUB_APP_PRIVATE_KEY="$(cat path/to/app-private-key.pem)"
export DB_USER=riffle DB_NAME=riffle DB_PASSWORD=change-me
python -m outcome_labeler                      # health on :8080, metrics on :9090
python -m outcome_labeler settle <tenant_id>   # rewrite a tenant's unsettled PRs now
```

From a checkout the miner's modules are found in `pipelines/ingestion/repo_miner`. To build the
image, from the repo root:
`docker build -f services/outcome-labeler/Dockerfile -t riffle-outcome-labeler .`

## Test

```bash
cd services/outcome-labeler && python -m pytest tests -q
# also run the Postgres tests (an empty database, admin login):
LABELER_TEST_DATABASE_URL=postgresql://postgres:pw@localhost:5432/postgres python -m pytest tests -q
```

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `PUBSUB_PROJECT_ID` | required | GCP project of the subscription, e.g. `example-project` |
| `SUBSCRIPTION_OUTCOME_LABELER_OUTCOME_EVENTS` | required | Subscription to the outcome-events topic |
| `GITHUB_APP_ID` | required | GitHub App id |
| `GITHUB_APP_PRIVATE_KEY` | required | GitHub App private key (PEM) |
| `DB_HOST` | `127.0.0.1` | Postgres host |
| `DB_PORT` | `5432` | Postgres port |
| `DB_USER` | required | Postgres user |
| `DB_NAME` | required | Postgres database |
| `DB_PASSWORD` | empty | Postgres password (empty for IAM or proxy login) |
| `DB_SSLMODE` | `disable` | Postgres `sslmode` |
| `SETTLE_SECONDS` | `3600` | Minimum seconds between rewrites of a tenant's unsettled PRs |
| `MAX_HELD_MESSAGES` | `20` | Messages held at once |
| `HEALTH_PORT` | `8080` | Health endpoint port (`/healthz`, `/readyz`) |
| `METRICS_PORT` | `9090` | Prometheus metrics port |
| `LOG_LEVEL` | `INFO` | Log level (JSON logs on stdout) |
| `CONTRACTS_DIR` | auto-detected | Directory holding `outcome_event.schema.json` |
| `MINER_DIR` | auto-detected | Directory holding the repo miner's modules |
| `RIFFLE_NO_API_CACHE` | `1` | Disables the miner's on-disk GitHub cache |
| `TMPDIR` | `/tmp` | Scratch directory for the miner |
| `SENTRY_DSN` | unset | Optional error tracking (Sentry or self-hosted GlitchTip); off unless set. Sends only the error and its stack: no request bodies, local variables, breadcrumbs or PR content |
| `SENTRY_ENVIRONMENT` | unset | Environment reported with errors (the chart sets `staging` or `prod`) |
| `RIFFLE_RELEASE` | unset (`IMAGE_TAG` if set) | Release reported with errors; the chart sets it to the image tag |
