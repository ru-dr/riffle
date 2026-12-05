The outcome labeller records what happened to each of a tenant's pull
requests: merged or not and why, reverted, hotfixed, broke CI on merge. It
writes these as the label columns of `mined_prs`, the table the trainer
learns from and the health check measures live accuracy on (ADR 0033).

```mermaid
%% caption: From GitHub events to labels
graph LR
  intake -->|OutcomeEvent| events[outcome-events]
  events --> labeler[outcome-labeler]
  labeler -->|reads as the App| gh[GitHub API]
  labeler --> pending[(outcome_prs)]
  labeler --> mined[(mined_prs labels)]
```

## Events it reads

| Event | What it does |
| --- | --- |
| `pr_closed` | Reads the PR and its timeline and works out the merge outcome with the miner's rules. A merged PR's commits and files are kept, to match later commits against |
| `pr_reopened` | Clears the PR's outcome: an open PR's labels are null |
| `push` to the default branch | Tests each pushed commit against the repository's PRs merged in the last 90 days, for a revert or a hotfix |
| `check_suite` on the default branch | If the commit is a PR's merge commit, records its CI result |

The label rules are the repo miner's (`labels.py`, `merge_labels.py`),
imported and never re-implemented, so a label here means what it meant in
training. A test checks the columns against the miner's own output for the
same findings.

## Rules it keeps

- **Null is not a pass.** No CI result seen: `label_ci_fail` is null and
  `ci_observed` is false. A revert not found yet: `days_to_revert` is null,
  with `revert_window_closed` saying whether that is final.
- **One tenant at a time.** Every statement runs as the event's tenant, so
  row-level security keeps it off other tenants' rows and off the public
  corpus.
- **It only updates.** What it learns about a PR whose `mined_prs` row does
  not exist yet waits in `outcome_prs` and is written when the row appears.
  Tenant rows are written by the [history backfill](/docs/architecture/backfill).
- **No LLM.** `close_reason_source` is always `rules`.

## Windows close with time

A label such as "reverted" can only be final once the 90-day window after the
merge has passed. A tenant's unsettled PRs are rewritten at most once an hour,
when one of its events arrives. A PR is settled once its window has passed
(or it closed unmerged) and its `mined_prs` row has the labels.

## Known limits

- No SZZ, and no correction for flaky checks: a failure from a flaky check
  counts.
- A PR's own commits come from GitHub's list, which stops at 250; a push lists
  at most 2048 commits.
- A tenant with no new events keeps its rows as last written until its next
  event or a manual settle.

Settings and deployment are in `services/outcome-labeler/README.md`. What
the labels mean is on [Labels and maturity](/docs/concepts/labels).
