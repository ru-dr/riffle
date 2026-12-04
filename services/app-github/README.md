# app-github (Python)

Shows each PR's place in the review queue on GitHub. It reads `ScoreResult`
(`contracts/score_result.schema.json`) from `score-results` and posts a check run named **Riffle** on
the PR's head commit, as the GitHub App.

```
score-results ─► app-github ─► GitHub: check run "Riffle" on <head_sha>, conclusion neutral
                     │
                     └─ installation token per tenant (tenant_id = installation id), from the App's key
```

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
| `WORKERS` | env | `4` (messages handled at once) |
| `HEALTH_PORT`, `METRICS_PORT` | env | `8080`, `9090` |
| `LOG_LEVEL` | env | `INFO` |

Health: `/healthz` (alive), `/readyz` (pulling messages). Metrics on 9090:
`riffle_app_github_messages_total{tenant,result}` (`created`, `updated`, `stale`, `invalid`, `rejected`,
`retry`, `error`), `riffle_app_github_latency_seconds`, `riffle_app_github_github_requests_total{endpoint,status}`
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
- **The optional comment** with the PR's position in the queue and a dashboard link (ADR 0020): it needs
  the dashboard's per-PR page and the `pr_output.rank_in_comment` setting.
- **Per-repo settings** from `org_config`: every installation gets the check as above.
