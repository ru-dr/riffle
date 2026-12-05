# pr-miner (Python)

Turns each PR event into the row the model was trained on: a row of
`contracts/mined_dataset.schema.json`, made by the repo miner's own code, published as a
`PrFeatures` message (`contracts/pr_features.schema.json`) for the scorer. ADR 0027.

```
pr-events ─► pr-miner ─► pr-features ─► scorer
              │
              ├─ installation token for the tenant (GitHub App JWT, RS256)
              ├─ the PR (REST), the repo's open PRs (for the concurrency columns)
              ├─ git clone once, then git fetch only what is new  (CACHE_DIR/repos)
              ├─ library.prepare_repo: the miner's per-repo setup, refreshed with only the new commits
              ├─ library.mine_open_pr → the miner's mine_pr(): LLM, Semgrep, OSV and SZZ off
              └─ publish { delivery_id, tenant_id, repo, pr_number, head_sha, action,
                           miner_version, mined_at, disabled_sources, row }
```

Invariants:
- **The row is made by the miner's code, never re-implemented here.** The image copies
  `pipelines/ingestion/repo_miner` and calls its library (`library.py`, miner 7.3.0), which calls the
  same `mine_pr()` batch runs use. Training and serving then agree by construction.
- **`miner_version` is the miner's `version.py`.** It must be the version the model in service was
  trained with; the scorer marks a row from another MAJOR version `invalid_input`.
- **The LLM is never called**, and no diff leaves the installation: only the row (numbers and flags)
  is published. `disabled_sources` is always `["llm", "semgrep", "osv"]`.
- **An open PR's outcome and label fields are null.** Unknown columns stay null, never 0.
- **Idempotent on `delivery_id`.** The published message is kept under `CACHE_DIR/published/`; a
  redelivered event publishes the same message again and is not mined again. The scorer is
  idempotent on the same key.
- **Fail open.** A PR that cannot be mined is logged and left unranked; it is never hidden.

| Example | File |
| --- | --- |
| A complete message (PR #42 of the fixture installation, from a real mined row) | `fixtures/pr_features/pull_request.opened.json` |

## What happens to a message

| Case | Result (`riffle_pr_miner_messages_total{result}`) |
| --- | --- |
| `opened`, `synchronize`, `reopened` or `ready_for_review` on an open PR | Mined at the event's `head_sha` and published: `published` |
| Any other action (`edited`, `labeled`, `ci_completed`) | Acknowledged, nothing published: `skipped_action`. The scorer is not fed these until rescoring on them is designed |
| The same `delivery_id` again | The stored message is published again: `duplicate` |
| The PR is closed by the time it is read | `skipped_closed` |
| The repo or PR is gone, or the App lost access (404) | `skipped_not_found` |
| The PR changes nothing the miner reads | `no_diff` |
| GitHub or git unreachable, a rate limit, the head not fetchable yet | Retried (nacked). On the 3rd delivery: `failed`, logged, acknowledged (the PR stays unranked) |
| The row breaks `mined_dataset` or `pr_features` | `invalid_output`: logged as an error, not published, not retried (a bug) |
| `pr-features` cannot be published | Not acknowledged, redelivered |
| Not JSON, or not a `PrEvent` | `dropped` |

**The diff mined** is the PR as it stands at the event's `head_sha`, against where it forked from its
base (`open_snapshot = exact`). For an `opened` event this is the at-open state the model was trained
on (ADR 0010); for a later push it is the PR at that push.

**Columns that need more than the PR** (all null unless their input is there):

| Columns | Input |
| --- | --- |
| `concurrent_open_prs_same_files`, `..._same_hunks` | The repo's open PRs, read per event; null when there are more than `OPEN_PR_LIMIT` |
| `author_prs_merged_repo` | The merged PRs found in the clone's history |
| `author_confirmed_maintainer` | `state/<tenant>/<owner>__<name>/maintainers.json` (`maintainers.Evidence.save`, written next to a batch run's snapshot captures) |
| The repo-wide columns (`repo_outside_merge_rate`, `similar_pr_count`, `release_cycle_position`, ...) | `state/<tenant>/<owner>__<name>/history.partial.jsonl`: earlier rows **with their sidecars**, as the install backfill's checkpoint (`<out>.partial.jsonl`) keeps them |
| CI-history columns | The Actions workflow-runs list, read with the installation token and cached per repo |
| Declared labels, account age | The PR's timeline and the author's account, read with the installation token |

Until the install backfill puts those two files in the state directory, the maintainer and repo-wide
columns are null for live rows, while training rows had them. The model accepts nulls, but this is a
gap between training and serving to close with the backfill (ADR 0027 Open).

## Settings

From `riffle-platform-settings` (Terraform): `PUBSUB_PROJECT_ID`, `SUBSCRIPTION_PR_MINER_PR_EVENTS`,
`TOPIC_PR_FEATURES`. From the Secret `pr-miner-secrets`: `GITHUB_APP_PRIVATE_KEY`. In the Application
(`infra/k8s/apps/staging/24-pr-miner.yaml`):

| Variable | Default | |
| --- | --- | --- |
| `GITHUB_APP_ID` | none, required (staging: 6017381) | The App's numeric ID. The process exits at start without it or the key |
| `CACHE_DIR` | `/tmp/pr-miner` | Repo copies (`repos/`), the miner's state (`state/`), published messages (`published/`) |
| `WORKERS` | 2 | Messages handled at once (one mine at a time per repo) |
| `TENANT_MAX_IN_FLIGHT` | 1 | Messages of one tenant at once; over it, nacked and redelivered |
| `MINER_GIT_WORKERS` | 2 | The miner's own parallel git work |
| `OPEN_PR_LIMIT` | 200 | Past this many open PRs, concurrency is null |
| `HEALTH_PORT`, `METRICS_PORT`, `LOG_LEVEL` | 8080, 9090, INFO | `/healthz`, `/readyz`; Prometheus metrics; JSON logs on stdout |

The token reaches git only as an `http.extraheader` in the clone's own config while one fetch and mine
run, never in a remote URL or a log.

## TODO

- **Keep the repo copies in the `snapshots` bucket.** Today they live in the pod's `/tmp` (an
  `emptyDir`): a new pod clones each repo again, and a big repo's first PR waits for the clone and
  the history index (minutes). Syncing `repos/` and `state/` to the bucket (the account may write
  it), or a persistent volume, is the next step; ADR 0027 leaves where copies live open.
- **The history backfill does not fill the state directory.** It runs in its own Job with its own
  clone (below), so `maintainers.json` and `history.partial.jsonl` are still not written for this
  Deployment, and the repo-wide columns of a live row stay null (ADR 0027 Open).
- **Disk.** The `/tmp` `emptyDir` has no size limit: the shared chart (`infra/k8s/charts/riffle-service`, `templates/deployment.yaml`) mounts it as `emptyDir: {}` with no option for `sizeLimit`. A limit (about 5Gi for staging) needs a new chart value, for example `tmpSizeLimit`, used by every service; until then very large repos need a node with room, or a volume.
- The published-message store under `published/` is not pruned; a pod restart clears it.

## History backfill (`python -m pr_miner backfill`)

The same image runs the history backfill (ADR 0040, `pr_miner/backfill.py`) as the CronJob
`repo-backfill` (`infra/k8s/platform/backfill`, every 5 minutes, one run at a time, as
`tenant-workflow`). A trigger on `repos` queues a request in `repo_backfills` when a repo is
installed, added or switched on in Settings; the job also queues enabled repos with no request.
For each request, tenants taking turns:

1. If fewer than `BACKFILL_RATE_RESERVE` core requests are left for the installation, the request
   waits for the reset (not counted as an attempt).
2. Clone, then the batch miner's `mine_repo()` in window mode: closed PRs created in the last
   `BACKFILL_DAYS`, at most `BACKFILL_MAX_PRS`, merge-outcome labels on; LLM, Semgrep, OSV and SZZ
   off. The installation token is renewed during the run.
3. Each row is checked against `mined_dataset` (a broken row is logged and skipped) and upserted
   into the tenant's `mined_prs` rows; an existing row is replaced only by one observed as late or
   later.
4. One `PrEvent` (`synchronize`, the current head) per open PR goes to `pr-events`, with
   `delivery_id` `rescan-<tenant>-<repo_id>-<requested epoch>:<pr>`, so the scorer ranks them again.
   This happens even when mining failed (fail open).
5. `done`, or retried after 5 and 30 minutes, then `failed` (at once when GitHub answers 404, 410 or
   451). `kubectl -n riffle-workers create job --from=cronjob/repo-backfill repo-backfill-now` runs it now.

| Setting | Default | Meaning |
| --- | --- | --- |
| `RIFFLE_DB_DSN` | required | Postgres, as a login with `riffle_app` and `riffle_lifecycle` |
| `TOPIC_PR_EVENTS` | `pr-events` | where the rescan events go |
| `BACKFILL_DAYS` | `90` | how far back closed PRs are mined |
| `BACKFILL_MAX_PRS` | `500` | at most this many PRs per repo |
| `BACKFILL_RATE_RESERVE` | `1500` | core requests kept for the live services |
| `BACKFILL_BUDGET_SECONDS` | `10800` | the run stops claiming after this |

## Run the tests

```bash
cd services/pr-miner
pip install -r requirements.txt -r requirements-dev.txt
python -m pytest tests -q
```

No network: a bare git repo stands in for GitHub, fakes for the App and Pub/Sub, and the real miner
library mines the PR. Set `PR_MINER_TEST_DATABASE_URL` (an empty Postgres, as an admin) to also run the
backfill's table, trigger and upsert tests on the real migrations. CI job `pr-miner`, with Postgres.

## Build

```bash
docker build -f services/pr-miner/Dockerfile -t riffle-pr-miner .    # from the repo root
```

## Deploy

With the shared chart (`infra/k8s/charts/riffle-service`), namespace `riffle-workers`, priority
`riffle-workers`, KEDA on `SUBSCRIPTION_PR_MINER_PR_EVENTS`
(`infra/k8s/apps/staging/24-pr-miner.yaml`). It runs as the `pr-miner` service account
(`infra/k8s/platform/identity`, Google account `riffle-staging-pr-miner`,
`infra/terraform/envs/staging/09-identity.tf`), which may read `pr-miner-pr-events`, publish
`pr-features`, read the GitHub App key, use the `snapshots` bucket and the tenant key.
Before the first sync: put the image tag in `image.tag` (`GITHUB_APP_ID` is set to the staging App, 6017381).
