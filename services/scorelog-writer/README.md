# scorelog-writer

Reads `score-log` messages from Pub/Sub and writes them as Parquet files on Cloud Storage, one file per
tenant and day per flush, at `score_log/tenant=<id>/date=<YYYY-MM-DD>/<HHMMSS>-<random>.parquet.enc`.
Each file is encrypted with its tenant's own data key (kept in Postgres `tenant_keys`, wrapped by KMS).
A message is acknowledged only after its file is stored, so a failed write is retried, never lost.

## Run locally

From the repo root (the writer imports `contracts/flatten.py` and reads `contracts/score_log.schema.json`):

```bash
pip install -r services/scorelog-writer/requirements.txt
export PUBSUB_PROJECT_ID=example-project SUBSCRIPTION_SCORE_LOG_WRITER=score-log-writer
export BUCKET_SCORE_LOG=example-bucket
export TENANT_KEK_ID=projects/example-project/locations/example-region/keyRings/example-ring/cryptoKeys/tenant-kek
export DB_HOST=127.0.0.1 DB_USER=riffle_app DB_NAME=riffle DB_PASSWORD=...
PYTHONPATH=services/scorelog-writer:contracts python -m scorelog_writer
```

To decrypt one file to CSV (needs the same Postgres and KMS settings):

```bash
PYTHONPATH=services/scorelog-writer:contracts python -m scorelog_writer read \
  gs://example-bucket/score_log/tenant=1/date=2026-01-01/120000-0a1b2c3d4e5f.parquet.enc
```

Ports: `8080` serves `/healthz` and `/readyz`; `9090` serves Prometheus `/metrics`.

## Test

```bash
cd services/scorelog-writer
pip install -r requirements.txt -r requirements-dev.txt
python -m pytest tests -q
```

The Postgres tests run only when `WRITER_TEST_DATABASE_URL` points at an empty database as an admin
(for example `postgresql://postgres:pw@localhost:5432/postgres`); they apply `infra/db/migrations`.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `PUBSUB_PROJECT_ID` | required | GCP project of the Pub/Sub subscription, e.g. `example-project` |
| `SUBSCRIPTION_SCORE_LOG_WRITER` | required | Subscription on the `score-log` topic |
| `BUCKET_SCORE_LOG` | required | Bucket the files are written to, e.g. `example-bucket` |
| `TENANT_KEK_ID` | required | Full resource name of the KMS key that wraps tenant data keys |
| `DB_HOST` | `127.0.0.1` | Postgres host |
| `DB_PORT` | `5432` | Postgres port |
| `DB_USER` | required | Postgres user (a member of `riffle_app`) |
| `DB_NAME` | required | Postgres database |
| `DB_PASSWORD` | none | Postgres password (empty for IAM auth) |
| `DB_SSLMODE` | `disable` | Postgres `sslmode` |
| `BATCH_ROWS` | `500` | Rows per file before a buffer is written |
| `FLUSH_SECONDS` | `60` | Longest a buffer waits before it is written |
| `KEY_CACHE_SECONDS` | `600` | How long an unwrapped data key is cached |
| `MAX_HELD_MESSAGES` | `5000` | Pub/Sub flow control: messages held unacknowledged |
| `CONTRACTS_DIR` | auto | Directory holding `score_log.schema.json` |
| `HEALTH_PORT` | `8080` | Health server port |
| `METRICS_PORT` | `9090` | Prometheus metrics port |
| `LOG_LEVEL` | `INFO` | Log level |
| `SENTRY_DSN` | unset | Optional error tracking (Sentry or self-hosted GlitchTip); off unless set. Sends only the error and its stack: no request bodies, local variables, breadcrumbs or PR content |
| `SENTRY_ENVIRONMENT` | unset | Environment reported with errors (the chart sets `staging` or `prod`) |
| `RIFFLE_RELEASE` | unset (`IMAGE_TAG` if set) | Release reported with errors; the chart sets it to the image tag |
