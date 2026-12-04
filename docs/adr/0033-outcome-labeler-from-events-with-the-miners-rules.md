# 0033: Label tenants' PRs from outcome events with the repo miner's rules

- **Date:** 2026-12-03
- **Status:** Accepted
- **Owners:** #5 Ingestion and #2 Training, with #8 GitHub App

## Context

Retraining and repo models need labels on a tenant's own PRs: whether each was merged and why not, and whether a
merged one was reverted, hotfixed or broke CI (ADR 0002, ADR 0009). The repo miner computes these on a clone of the
repository, with `git log` over the default branch for reverts and hotfixes and GitHub's API for timelines and CI.
A live installation has no clone, and the labels must keep the meaning they had in training. `mined_prs` (ADR 0029)
holds the labels; it does not hold a PR's merge commit, its own commits or its changed files, which matching a later
commit needs. Intake publishes `outcome-events` (`contracts/outcome_event.schema.json`): PR closed or reopened,
pushes to the default branch and check suites on it, with identifiers only.

## Decision

- **A service, `services/outcome-labeler`, consumes `outcome-events`** and reads the rest as the GitHub App (the
  `outcome-labeler` identity already has the App key, the subscription and `riffle_app`).
- **The rules are the miner's code, imported.** `labels.py` exposes the per-commit tests `revert_matcher` and
  `hotfix_matcher` and the pure `outcome_labels`, which `build_labels` now calls too (no change in the miner's
  output, so no version bump); merge-outcome labels come from `merge_labels.build_merge_labels`, CI from
  `github_api.GitHubAPI.check_conclusion`. The image copies those modules from `pipelines/ingestion/repo_miner`.
- **Revert and hotfix are found from pushes:** each commit pushed to the default branch is read from GitHub and tested
  against the repo's PRs merged in the last `label_lookahead_days` (90). The first match sets `days_to_revert` or
  `days_to_hotfix`.
- **State in a new table, `outcome_prs`** (migration `20261203000002_outcome_prs.sql`), one row per tenant, repo and
  closed PR: merge facts, own commits, changed files, merge labels, delays and the merge commit's CI. Forced
  row-level security on `tenant_id`; services may select, insert and update.
- **It only updates `mined_prs`.** It never inserts a row: a row without features would be a training row of
  nulls. A PR whose row does not exist yet stays unsettled and is written when the row appears.
- **Columns are recomputed with `observed_through` = now** after each event, and for a tenant's unsettled PRs at
  most once per `SETTLE_SECONDS` (3600) when one of its events arrives. A PR is settled when it closed unmerged, or
  90 days after its merge, once its row has the labels.
- **No LLM:** `close_reason_source` is always `rules`.

## Options not taken

| Option | Why not |
| --- | --- |
| Keep a clone per repo and run the miner's `build_labels` on it | Storage and fetch work per tenant repo; the pr-miner's saved clones (ADR 0027) do not exist yet |
| Publish commit messages and files in the outcome event | Intake would carry repository content; it publishes identifiers only and never calls GitHub |
| Insert a `mined_prs` row when none exists | A row of null features would enter training and history |
| Write the labeler's state into `mined_prs` (new columns) | `mined_prs` follows the `mined_dataset` contract column for column (`contracts/tests/test_mined_prs_table.py`) |
| A CronJob that settles every tenant on a schedule | Under row-level security a service cannot list tenants; a cross-tenant read needs a role or function nobody has agreed |

## Consequences

- Tenant labels appear in `mined_prs` once the pr-miner or the install backfill writes the rows (not built yet).
- Differences from a miner run, written in the service's README: no SZZ columns (null, as without `--szz`); no flaky
  correction (`flaky.apply` needs the repo's CI history), so `ci_fail_flaky_only` is false when CI was observed; a
  PR's own commits stop at GitHub's 250; a push lists at most 2048 commits.
- One GitHub call per pushed commit when the repo has a PR merged in the last 90 days.
- Invariants: labels are outcomes, not model inputs, so scoring stays point-in-time as long as history features
  only count outcomes before the scored PR opened (the `days_to_*` columns allow that cut). Nothing leaves the
  installation. The LLM is not used.
- The GitHub App must subscribe to `push` events.

## Revisit if

- The pr-miner keeps clones (ADR 0027): `build_labels` could run on them, with SZZ and the flaky correction.
- Live label rates differ clearly from the corpus's for the same kind of repository.
- GitHub calls per push become a cost or rate-limit problem.

## Open

- How unsettled PRs of a tenant with no events get their windows closed without an event (a cross-tenant way to list
  tenants with unsettled rows).
- Whether the flaky correction should run here, and with what CI history.
