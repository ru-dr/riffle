When a repository is enabled, Riffle mines its recent closed pull requests
into the tenant's history and rescores its open ones, so a new installation
does not start from nothing (ADR 0040).

> **Proposed.** This page describes pull request #226, which is not merged
> yet.

## Why

A new installation has no history of its own. Without it the scorer treats
every repository as brand new, ranking bands wait for 20 scored PRs, the
outcome labeller has no rows to write labels on, and there is nothing to
train a repository's own model on.

## How it works

```mermaid
%% caption: A repository enabled, then backfilled
graph LR
  repos[(repos)] -->|trigger: enabled| queue[(repo_backfills)]
  job["repo-backfill<br/>every 5 minutes"] --> queue
  job -->|the batch miner| mined[(mined_prs)]
  job -->|one PrEvent per open PR| events[pr-events]
  events --> rescored[open PRs rescored]
```

1. **A request.** A database trigger queues a backfill when a repository is
   added enabled (installation, repository added) or switched back on on the
   Settings page. Neither the installation worker nor the dashboard needs to
   know.
2. **The rows.** A scheduled job runs the batch repo miner on the repository:
   closed pull requests from the last 90 days, at most 500, with the
   merge-outcome labels. The LLM, Semgrep, OSV and SZZ are off. Each row is
   checked against the `mined_dataset` contract and written as the tenant's.
3. **The rescore.** One event per open pull request is published, so the
   scorer ranks them again with the new history.

## Rules it keeps

- **Idempotent.** A row is only replaced by one observed as late or later,
  and the rescore events have stable delivery IDs, so a rerun changes
  nothing.
- **Fair.** One repository at a time, tenants taking turns. A request waits
  for GitHub's rate-limit reset when fewer than 1500 requests are left, so the
  live services keep their share.
- **Fail open.** A failed backfill is retried after 5 and then 30 minutes,
  then marked failed. Open pull requests are rescored even when mining failed,
  and scoring never waits on a backfill.
- **Nothing leaves the installation**, and nothing in the miner is specific to
  one repository.

## Open

- Whether 90 days and 500 pull requests are the right defaults per plan.
- Backfill progress is not shown on the dashboard yet.
