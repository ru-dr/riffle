When a repository is enabled, Riffle mines its recent closed pull requests
into the tenant's history and rescores its open ones, so a new installation
does not start from nothing.

## Why

A new installation has no history of its own. Without it the scorer treats
every repository as brand new, rank bands wait for 20 scored PRs, the
outcome labeller has no rows to write labels on, there is nothing to train a
repository's own model on, and the repository-wide inputs of live rows stay
empty.

## How it works

```mermaid
%% caption: A repository enabled, then backfilled
graph LR
  repos[(repos)] -->|trigger: enabled| queue[(repo_backfills)]
  job["repo-backfill<br/>every 5 minutes"] --> queue
  job -->|the batch miner| mined[(mined_prs)]
  job -->|history and sidecars| bucket[(snapshots bucket)]
  bucket --> miner[pr-miner]
  job -->|one PrEvent per open PR| events[pr-events]
  events --> rescored[open PRs rescored]
```

1. **A request.** A database trigger queues a backfill when a repository is
   added enabled (installation, repository added) or switched back on on the
   Settings page. The request shows as "History backfill: queued" on the
   dashboard's Repositories page.
2. **The rows.** The `repo-backfill` CronJob, every five minutes, claims the
   next request and runs the batch repo miner on the repository: closed pull
   requests from the last 90 days, at most 500, with the merge-outcome
   labels. The LLM, Semgrep, OSV and SZZ are off. Recently closed pull
   requests are kept too: whether an outcome is mature enough to train on is
   decided at training time from each row's `observed_through`, so a recent
   row already serves as history. Each row is checked against the
   `mined_dataset` contract and written as the tenant's.
3. **The hand-over.** The rows and the miner's sidecar state go to the
   snapshots bucket. The pr-miner downloads them, so live rows for that
   repository get the repository-wide columns (the miner's `repo_local` and
   `merge_signals` features) from the batch miner's own code instead of
   null.
4. **The rescore.** One event per open pull request is published, so the
   scorer ranks them again with the new history.

The same pass is also installed as the Argo Workflows template
`tenant-backfill`, with retries, a six-hour deadline and a mutex so only one
runs at a time.

## On the dashboard

The Repositories page shows each repository's backfill:

| Status | Shown as |
| --- | --- |
| Waiting | History backfill: queued (or retrying, with the last error) |
| Running | History backfill: running |
| Done | History backfilled, with the pull requests of history written and the open ones rescored |
| Failed | History backfill failed, with the error. Ranking goes on without it; switching the repository off and on again in Settings queues it again |

## Rules it keeps

- **Idempotent.** A row is only replaced by one observed as late or later,
  and the rescore events have stable delivery IDs, so a rerun changes
  nothing.
- **Fair.** One repository at a time, tenants taking turns. A request waits
  for GitHub's rate-limit reset when fewer than 1,500 requests are left, so
  the live services keep their share, and a pass stops claiming work after
  three hours.
- **Fail open.** A failed backfill is retried with a backoff, then marked
  failed. Open pull requests are rescored even when mining failed, and
  scoring never waits on a backfill. Without the bucket, live rows keep their
  repository-wide columns null.
- **Nothing leaves the installation**, and nothing in the miner is specific to
  one repository.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `BACKFILL_DAYS` | `90` | How far back closed pull requests are mined |
| `BACKFILL_MAX_PRS` | `500` | At most this many per repository |
| `BACKFILL_RATE_RESERVE` | `1500` | GitHub requests kept for the live services |
| `BACKFILL_BUDGET_SECONDS` | `10800` | A pass stops claiming requests after this |
| `BUCKET_SNAPSHOTS` | unset | Where histories are handed to the pr-miner |

The full list is in `services/pr-miner/README.md`.
