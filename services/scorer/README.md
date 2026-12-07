# scorer

Reads `PrFeatures` messages from Pub/Sub, builds the model's inputs from the PR row plus the repo's earlier
PRs in `mined_prs` (with the training feature code), scores with the repo's own model or the global one from
MLflow, stores the result in `score_results` and publishes `ScoreResult` and `ScoreLog`. Scoring is
idempotent per `delivery_id` and fails open: every PR is stored and published, ranked or unranked with a reason.

The repo's org_config `mode` (Settings, General, merged with the org's and the repo's `.github/riffle.yml` like the
ranking settings, cached a minute) is carried on every `ScoreResult` as `mode`. `shadow` scores, stores and logs exactly as `active`; only
app-github reads it, and posts nothing. `off` stores and publishes the PR unranked with `mode_off` (still listed).
Settings that cannot be read, or are invalid, give `active`: today's behaviour.

`riffle_scorer/` is not part of the service image: it is the model library the trainer imports.

## Run locally

From the repo root (the scorer imports `pipelines/training/outcome_features.py` and reads `contracts/`).
The model is not in the image: register one in MLflow and point the `champion` alias at it.

```bash
pip install -r services/scorer/requirements.txt
export PUBSUB_PROJECT_ID=example-project SUBSCRIPTION_SCORER_PR_FEATURES=scorer-pr-features
export TOPIC_SCORE_RESULTS=score-results TOPIC_SCORE_LOG=score-log
export DB_HOST=127.0.0.1 DB_USER=riffle_app DB_NAME=riffle DB_PASSWORD=...
export MLFLOW_TRACKING_URI=http://localhost:5000
PYTHONPATH=services/scorer:pipelines/training CONTRACTS_DIR=contracts python -m scorer
```

Ports: `8080` serves `/healthz` and `/readyz` (ready once the first model check is done and messages are
pulled); `9090` serves Prometheus `/metrics`. `python -m scorer healthcheck` exits 0 if `/healthz` answers.

## Test

```bash
cd services/scorer
pip install -r requirements.txt -r requirements-dev.txt
python -m pytest tests -q
```

The Postgres tests run only when `SCORER_TEST_DATABASE_URL` points at an empty database as an admin
(for example `postgresql://postgres:pw@localhost:5432/postgres`); they apply `infra/db/migrations`.
Set `RIFFLE_MODEL_DIR` to a trained model folder to also score the fixture with the real model.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `PUBSUB_PROJECT_ID` | required | GCP project of the topics and subscription, e.g. `example-project` |
| `SUBSCRIPTION_SCORER_PR_FEATURES` | required | Subscription on the `pr-features` topic |
| `TOPIC_SCORE_RESULTS` | required | Topic for `ScoreResult` messages |
| `TOPIC_SCORE_LOG` | required | Topic for `ScoreLog` messages |
| `DB_HOST` | `127.0.0.1` | Postgres host |
| `DB_PORT` | `5432` | Postgres port |
| `DB_USER` | required | Postgres user (a member of `riffle_app`) |
| `DB_NAME` | required | Postgres database |
| `DB_PASSWORD` | none | Postgres password (empty for IAM auth) |
| `DB_SSLMODE` | `disable` | Postgres `sslmode` |
| `MLFLOW_TRACKING_URI` | `http://mlflow.riffle-ml.svc:5000` | MLflow server (the default is the in-cluster service) |
| `MODEL_NAME` | `riffle-outcome-setup-g` | Global registered model |
| `MODEL_ALIAS` | `champion` | Alias of the version in service |
| `MODEL_VARIANT` | `new_repos` | Bundle of the global model to score with |
| `REPO_MODEL_TEMPLATE` | `riffle-outcome-{owner}-{repo}` | Name of a repo's own model; empty turns repo models off |
| `REPO_MODEL_VARIANT` | `seen_repos` | Bundle of a repo model to score with |
| `MAX_REPO_MODELS` | `8` | Repo models kept in memory |
| `MODEL_CHECK_SECONDS` | `60` | How often the alias is checked for a new version |
| `MODEL_FIRST_WAIT_SECONDS` | `300` | How long the first model check may take before messages are pulled |
| `WORKERS` | `16` | Messages scored at once |
| `TENANT_MAX_IN_FLIGHT` | `WORKERS / 4` | Messages of one tenant scored at once (fair share) |
| `HISTORY_DAYS` | `365` | Window of earlier PRs read from `mined_prs` (match the trainer's) |
| `HISTORY_CACHE_SECONDS` | `300` | Cache of a repo's history |
| `PLAN_CACHE_SECONDS` | `300` | Cache of a tenant's plan |
| `SETTINGS_CACHE_SECONDS` | `60` | Cache of a tenant's ranking settings |
| `EXPLAIN` | `true` | `false` turns off the SHAP reasons written after each ranked score |
| `EXPLAIN_TIMEOUT_SECONDS` | `2` | Time box for one explanation |
| `EXPLAIN_TOP_K` | `5` | Reasons stored per score |
| `CONTRACTS_DIR` | auto | Directory holding the JSON Schemas |
| `HEALTH_PORT` | `8080` | Health server port |
| `METRICS_PORT` | `9090` | Prometheus metrics port |
| `LOG_LEVEL` | `INFO` | Log level |
| `SENTRY_DSN` | unset | Optional error tracking (Sentry or self-hosted GlitchTip); off unless set. Sends only the error and its stack: no request bodies, local variables, breadcrumbs or PR content |
| `SENTRY_ENVIRONMENT` | unset | Environment reported with errors (the chart sets `staging` or `prod`) |
| `RIFFLE_RELEASE` | unset (`IMAGE_TAG` if set) | Release reported with errors; the chart sets it to the image tag |

`riffle_scorer/registry.py` (the trainer's library) reads its own settings: `MLFLOW_TRACKING_URI`,
`RIFFLE_MODEL_TEMPLATE` (`riffle-outcome-{owner}-{repo}`), `RIFFLE_GLOBAL_MODEL` (`riffle-outcome-setup-g`),
`RIFFLE_MODEL_ALIAS` (`champion`), `RIFFLE_MODEL_CACHE` (`/var/cache/riffle/models`), `RIFFLE_BUNDLE`
(force `seen_repos` or `new_repos`) and `RIFFLE_CHAMPION_TTL` (`300` seconds between alias lookups).
