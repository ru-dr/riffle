# app-github (Python)

Shows each PR's place in the review queue on GitHub. It reads `ScoreResult`
(`contracts/score_result.schema.json`) from `score-results` and posts a check run named **Riffle** on
the PR's head commit, as the GitHub App.

```
score-results ─► app-github ─► GitHub: check run "Riffle" on <head_sha>, conclusion neutral
                     │
                     └─ installation token per tenant (tenant_id = installation id), from the App's key
```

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

## What the check shows

Only the band, as ADR 0020 fixes it. The score, the chances, the reasons and the explanation are never
put on a PR; they are for the dashboard.

| Result | Title | Summary |
| --- | --- | --- |
| Ranked | `Review queue band: Review first` (or `Senior review recommended`, `Standard`) | The band, the ranking mode, when it was scored, the commit and `model_version` |
| Unranked | `Not ranked` | Why (`model_unavailable`, `not_outside_contributor`, `scoring_failed`, `invalid_input`, `plan_limit`, `repo_disabled`), and that the PR stays in the queue |

Invariants:
- **Never blocks a PR.** The conclusion is always `neutral`, ranked or not. Riffle never merges,
  approves or hides a PR.
- **Fail open.** An unranked result still gets a check that says why.
- **Idempotent per `delivery_id`.** A head commit has at most one Riffle check run of this App. A result
  for a commit that already has one updates it (`external_id` is the latest `delivery_id`), so a
  redelivered message rewrites the same text. A result scored before the one shown (its `scored_at` is
  earlier than the check's `completed_at`) is skipped, so a late redelivery never brings an old band back.
  Results for the same commit are posted one at a time within a pod.
- **Tokens are never logged.** Errors carry GitHub's status and short message only.

## What happens to a message

| Case | Result |
| --- | --- |
| Valid result | Check run created or updated; acknowledged |
| An older result for a commit whose check is newer | Skipped (`stale`); acknowledged |
| Not JSON, or breaks the `score_result` contract | Dropped and logged (`invalid`); GitHub is not called |
| GitHub refuses for good: App uninstalled (404), no `checks: write` (403), unknown commit (422) | Dropped and logged (`rejected`) |
| GitHub 5xx or network error | Not acknowledged; redelivered after the subscription's backoff (10 s to 10 min) |
| Rate limited (429, or 403 with `x-ratelimit-remaining: 0`) | The installation is paused until GitHub's reset time (`retry-after` or `x-ratelimit-reset`). A wait up to `RATE_LIMIT_INLINE_WAIT_SECONDS` is slept; a longer one redelivers the message, and that tenant's other messages wait without calling GitHub |
| Any other error | Redelivered. After 5 deliveries the message goes to `score-results-dead-letter`, kept 7 days |

## GitHub App login

1. A JWT (RS256, nine minutes) signed with `GITHUB_APP_PRIVATE_KEY`, issuer `GITHUB_APP_ID`.
2. Swapped for an installation token (`POST /app/installations/{tenant_id}/access_tokens`), cached
   per installation until five minutes before it expires. A 401 drops the cached token and tries once
   more.

The App needs the repository permission **Checks: Read and write**. Each installation must accept it
when the permission is added.

## Settings

| Variable | From | Default |
| --- | --- | --- |
| `PUBSUB_PROJECT_ID` | settings (`riffle-platform-settings`) | required |
| `SUBSCRIPTION_APP_SCORE_RESULTS` | settings | required |
| `GITHUB_APP_ID` | the Application's `env` (not a secret) | required |
| `GITHUB_APP_PRIVATE_KEY` | Secret `app-github-secrets` (Secret Manager `riffle-staging-github-app-private-key`) | required |
| `GITHUB_API_URL` | env | `https://api.github.com` |
| `GITHUB_TIMEOUT_SECONDS` | env | `15` |
| `RATE_LIMIT_INLINE_WAIT_SECONDS` | env | `10` |
| `DASHBOARD_URL` | env | unset: Dashboard address, e.g. `https://riffle.example.com/app`: the comment's link and the check run's Details link; unset leaves both out |
| `DB_HOST`, `DB_PORT` | env | `127.0.0.1`, `5432`: Postgres, for the comment setting |
| `DB_USER`, `DB_NAME` | env | unset: Postgres login (a `riffle_app` role) and database; unset turns comments off |
| `DB_PASSWORD` | env | empty: Empty for IAM login through the Cloud SQL Proxy |
| `DB_SSLMODE` | env | `disable`: `require` for TLS |
| `SETTINGS_CACHE_SECONDS` | env | `60`: How long a tenant's comment setting is cached |
| `WORKERS` | env | `4` (messages handled at once) |
| `HEALTH_PORT`, `METRICS_PORT` | env | `8080`, `9090` |
| `LOG_LEVEL` | env | `INFO` |

Health: `/healthz` (alive), `/readyz` (pulling messages). Metrics on 9090:
`riffle_app_github_messages_total{tenant,result}` (`created`, `updated`, `stale`, `invalid`, `rejected`,
`retry`, `error`, `shadow`, `off`), `riffle_app_github_latency_seconds`, `riffle_app_github_github_requests_total{endpoint,status}`
and `riffle_app_github_rate_limited_total`.

## Run and test

```bash
cd services/app-github && python -m pytest tests -q     # CI job `app-github`: a fake GitHub, no network
docker build -f services/app-github/Dockerfile -t riffle-app-github .   # from the repo root
```

Deployed by `infra/k8s/apps/staging/26-app-github.yaml` (namespace `riffle-serving`, KEDA on the
subscription's backlog). Its header lists what must be set before the first start.

## Not here yet

- **Installation events** (`app-installation-events`, the tenant workflow, ADR 0025/0032). The service
  account may read that subscription; this service does not consume it yet.
- **Per-repo settings** from `org_config`: every installation gets the check as above.
