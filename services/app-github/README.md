# app-github

Reads `ScoreResult` messages (`contracts/score_result.schema.json`) from a Pub/Sub subscription and,
as the GitHub App, posts a check run named **Riffle** on the PR's head commit showing only its
review-queue band (or why it is unranked). The conclusion is always `neutral`: it never blocks a PR.
Posting is idempotent per commit; an older result never replaces a newer one.

The App needs the repository permission **Checks: Read and write**.

## Run locally

```bash
cd services/app-github
pip install -r requirements.txt
export PUBSUB_PROJECT_ID=example-project
export SUBSCRIPTION_APP_SCORE_RESULTS=app-score-results
export GITHUB_APP_ID=123456
export GITHUB_APP_PRIVATE_KEY="$(cat path/to/app-private-key.pem)"
python -m app_github      # health on :8080 (/healthz, /readyz), metrics on :9090
```

Or build the image from the repo root:
`docker build -f services/app-github/Dockerfile -t riffle-app-github .`

## Test

```bash
cd services/app-github && python -m pytest tests -q
```

Uses a fake GitHub; no network.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `PUBSUB_PROJECT_ID` | required | GCP project of the subscription, e.g. `example-project` |
| `SUBSCRIPTION_APP_SCORE_RESULTS` | required | Subscription to the score-results topic |
| `GITHUB_APP_ID` | required | GitHub App id |
| `GITHUB_APP_PRIVATE_KEY` | required | GitHub App private key (PEM) |
| `GITHUB_API_URL` | `https://api.github.com` | GitHub API base URL |
| `GITHUB_TIMEOUT_SECONDS` | `15` | Timeout per GitHub call |
| `RATE_LIMIT_INLINE_WAIT_SECONDS` | `10` | Longest rate-limit wait slept inline; longer waits redeliver the message |
| `WORKERS` | `4` | Messages handled at once |
| `HEALTH_PORT` | `8080` | Health endpoint port |
| `METRICS_PORT` | `9090` | Prometheus metrics port |
| `LOG_LEVEL` | `INFO` | Log level (JSON logs on stdout) |
| `CONTRACTS_DIR` | auto-detected | Directory holding `score_result.schema.json` |
| `SENTRY_DSN` | unset | Optional error tracking (Sentry or self-hosted GlitchTip); off unless set. Sends only the error and its stack: no request bodies, local variables, breadcrumbs or PR content |
| `SENTRY_ENVIRONMENT` | unset | Environment reported with errors (the chart sets `staging` or `prod`) |
| `RIFFLE_RELEASE` | unset (`IMAGE_TAG` if set) | Release reported with errors; the chart sets it to the image tag |
