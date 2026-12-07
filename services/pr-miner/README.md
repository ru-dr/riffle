# pr-miner (Python)

Turns each PR event into the row the model was trained on: a row of
`contracts/mined_dataset.schema.json`, made by the repo miner's own code, published as a
`PrFeatures` message (`contracts/pr_features.schema.json`) for the scorer. ADR 0027.
By default no LLM is called and no diff leaves the installation; an account that opts in to external enrichment
(see below) gets the batch miner's LLM flags and OSV lookups.
The same image runs the history backfill and the tenant purge, which deletes uninstalled installations' data 30
days after the uninstall (below).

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
- **By default the LLM is never called**, and no diff leaves the installation: only the row (numbers and
  flags) is published, and `disabled_sources` is `["llm", "semgrep", "osv"]`. An account that opted in to external
  enrichment gets `["semgrep"]` (below).
- **An open PR's outcome and label fields are null.** Unknown columns stay null, never 0.
- **Idempotent on `delivery_id`.** The published message is kept under `CACHE_DIR/published/`; a
  redelivered event publishes the same message again and is not mined again. The scorer is
  idempotent on the same key.
- **Fail open.** A PR that cannot be mined is logged and left unranked; it is never hidden.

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

In the cluster (`infra/k8s/apps/staging/24-pr-miner.yaml`) the pr-miner logs in to Postgres as `riffle_app` to read the
opt-in, and reads Riffle's Gonka account from the optional Secret `pr-miner-enrichment`. That Secret exists only
once `riffle-staging-gonka-private-key` and `riffle-staging-gonka-address` have versions and
`infra/k8s/platform/secrets/enrichment-secrets.yaml` is enabled; until then hosted enrichment stays off, and an
account's own endpoint still works. The scorer's git-only model name is `MODEL_NAME_GITONLY`
(`riffle-outcome-setup-g-gitonly`).

## Example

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
| The repo-wide columns (`repo_outside_merge_rate`, `similar_pr_count`, `release_cycle_position`, ...) | `state/<tenant>/<owner>__<name>/history.partial.jsonl`: the repo's earlier rows **with their sidecars**, written by the history backfill to `gs://$BUCKET_SNAPSHOTS/pr-miner-history/<tenant>/<owner>__<name>/history.partial.jsonl` and downloaded before a PR is mined (ADR 0044) |
| CI-history columns | The Actions workflow-runs list, read with the installation token and cached per repo |
| Declared labels, account age | The PR's timeline and the author's account, read with the installation token |

**The repo-wide columns' history** (`pr_miner/history.py`, ADR 0044): before mining a PR the service
asks the bucket, at most every 10 minutes per repo, whether the repo's history object is newer than
the file in the state directory, and downloads it if so. History counts only for PRs closed (or
merged and matured) before the live PR opened, by the batch code itself. Fail open: no bucket, no
object (a repo not backfilled yet) or a download error leaves the columns null, as before, with a
`history download failed` warning in the log. `maintainers.json` is still not written, so
`author_confirmed_maintainer` stays null for live rows.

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

The purge logs in as its own user, `riffle-staging-tenant-purge`, which has only `riffle_tenant_purge` and never
`riffle_app`. That role can read every tenant's status and account login, can read the repo names only of tenants
that are due, and can delete only tenants that are due. Postgres enforces the 30 days too, so a wrong flag cannot
delete a tenant early.

| Setting (purge) | Default | Meaning |
| --- | --- | --- |
| `RIFFLE_DB_DSN` | required | Postgres, as the login with `riffle_tenant_purge` only |
| `BUCKET_SNAPSHOTS`, `BUCKET_SCORE_LOG` | from `riffle-platform-settings` | Required by `purge --apply` |
| `MLFLOW_TRACKING_URI` | unset | MLflow, for the model deletion; required by `purge --apply` |
| `MLFLOW_EXPERIMENT` | `riffle-outcome` | Experiment the trainer logs repo runs to |
| `RIFFLE_MODEL_TEMPLATE` | `riffle-outcome-{owner}-{repo}` | Per-repo model name, as the scorer and the trainer build it |

`python -m pr_miner purge` is a dry run that reports and deletes nothing; `purge --apply` deletes.


## Settings

From `riffle-platform-settings` (Terraform): `PUBSUB_PROJECT_ID`, `SUBSCRIPTION_PR_MINER_PR_EVENTS`,
`TOPIC_PR_FEATURES`, `BUCKET_SNAPSHOTS` (the repo histories; without it they are not downloaded). From the Secret `pr-miner-secrets`: `GITHUB_APP_PRIVATE_KEY`. In the Application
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
- **The history the backfill hands over goes stale.** It is the repo's closed PRs as of its last
  backfill (ADR 0044); PRs closed since are missing, so the repo-wide counts shrink over time until
  the repo is backfilled again. Refreshing it (a periodic backfill, or appending rows as PRs close)
  is open, and so is encrypting the object with the tenant's data key. (A tenant's
  `pr-miner-history/<tenant>/` prefix is deleted by the tenant purge.)
- **`maintainers.json` is not written for this Deployment**, so `author_confirmed_maintainer` is
  null for live rows (ADR 0027 Open).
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
   `BACKFILL_DAYS`, at most `BACKFILL_MAX_PRS`, merge-outcome labels on, recent PRs included (the
   miner's `min_age_days` is 0: training decides maturity from `observed_through`); LLM, Semgrep, OSV and SZZ
   off. The installation token is renewed during the run.
3. Each row is checked against `mined_dataset` (a broken row is logged and skipped) and upserted
   into the tenant's `mined_prs` rows; an existing row is replaced only by one observed as late or
   later. The valid rows, with the sidecars the miner's checkpoint kept for them, are uploaded to
   `gs://$BUCKET_SNAPSHOTS/pr-miner-history/<tenant>/<owner>__<name>/history.partial.jsonl` for the
   live service (ADR 0044); an upload error is logged and the request still finishes.
4. One `PrEvent` (`synchronize`, the current head) per open PR goes to `pr-events`, with
   `delivery_id` `rescan-<tenant>-<repo_id>-<requested epoch>:<pr>`, so the scorer ranks them again.
   This happens even when mining failed (fail open).
5. `done`, or retried after 5 and 30 minutes, then `failed` (at once when GitHub answers 404, 410 or
   451). `kubectl -n riffle-workers create job --from=cronjob/repo-backfill repo-backfill-now` runs it now.

| Setting | Default | Meaning |
| --- | --- | --- |
| `RIFFLE_DB_DSN` | required | Postgres, as a login with `riffle_app` and `riffle_lifecycle` |
| `TOPIC_PR_EVENTS` | `pr-events` | where the rescan events go |
| `BUCKET_SNAPSHOTS` | none (from `riffle-platform-settings`) | where the history for the live service goes; unset, it is not uploaded |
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

No network: a bare git repo stands in for GitHub, fakes for the App, Pub/Sub and Cloud Storage, and the real miner
library mines the PR. Set `PR_MINER_TEST_DATABASE_URL` (an empty Postgres, as an admin) to also run the
backfill's table, trigger and upsert tests and the purge's tests on the real migrations. CI job `pr-miner`, with Postgres.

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
