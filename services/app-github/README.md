# app-github

Reads `ScoreResult` messages (`contracts/score_result.schema.json`) from a Pub/Sub subscription and,
as the GitHub App, posts a check run named **Riffle** on the PR's head commit showing only its
review-queue band (or why it is unranked). The conclusion is always `neutral`: it never blocks a PR.
Posting is idempotent per commit; an older result never replaces a newer one.

**PR comment (optional, off by default).** When the tenant's `pr_output.post_comment` is true (Settings, On
GitHub), PRs in a band listed in `pr_output.bands_with_comment` get one comment, found by a hidden marker and
edited in place: the band, when and for which commit, and a link to the dashboard. Never the score, a
probability, the reasons or the model. The comment is removed when the PR moves to an unlisted band or is
unranked for a lasting reason (`repo_disabled`, `plan_limit`, `not_outside_contributor`); a passing failure
leaves it. The setting is read from Postgres (`tenant_settings`, as the tenant, cached a minute); any read
error means no comment. Without `DB_USER` and `DB_NAME` comments are off.

The App needs the repository permissions **Checks: Read and write** and, for the comment, **Pull requests:
Read and write**. Installations made before the comment must accept the new permission on GitHub; until then
GitHub refuses the comment, which is logged once (checked again hourly) while the check run is still posted.

**Shadow and off modes.** When the result's `mode` (the repo's org_config `mode`, set by the scorer from the
dashboard settings and `.github/riffle.yml`) is `shadow` or `off`, or its `unranked_reason` is `mode_off`,
nothing is posted to GitHub: no token, no check run and no PR comment, even when `pr_output.post_comment` is on.
The message is acknowledged and counted with result `shadow` or `off`. A check run or comment posted earlier, in
active mode, is left as it is. A result without `mode` (an older scorer, or settings the scorer could not read,
which it publishes as `active`) is posted as before.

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
| `DASHBOARD_URL` | unset | Dashboard address, e.g. `https://riffle.example.com/app`: the comment's link and the check run's Details link; unset leaves both out |
| `DB_HOST`, `DB_PORT` | `127.0.0.1`, `5432` | Postgres, for the comment setting |
| `DB_USER`, `DB_NAME` | unset | Postgres login (a `riffle_app` role) and database; unset turns comments off |
| `DB_PASSWORD` | empty | Empty for IAM login through the Cloud SQL Proxy |
| `DB_SSLMODE` | `disable` | `require` for TLS |
| `SETTINGS_CACHE_SECONDS` | `60` | How long a tenant's comment setting is cached |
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
