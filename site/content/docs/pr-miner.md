The pr-miner turns each pull request event into the row the model was
trained on: a row of the `mined_dataset` contract, made by the repo miner's
own code, published as a `PrFeatures` message for the scorer (ADR 0027).

```mermaid
%% caption: The pr-miner between intake and the scorer
graph LR
  events[pr-events] --> miner[pr-miner]
  miner -->|installation token| gh[GitHub API]
  miner -->|clone once, then fetch| git[(repo copy)]
  miner -->|PrFeatures| features[pr-features]
  features --> scorer
```

## Why the row is the miner's

The model was trained on rows the repo miner made from closed pull
requests. If the live service computed its inputs any other way, training and
serving would drift apart without a test noticing. So the pr-miner does not
re-implement anything: its image copies `pipelines/ingestion/repo_miner` and
calls the miner's library, which calls the same `mine_pr()` that batch runs
use. Training and serving agree by construction.

The row carries the miner's `miner_version`. The scorer refuses a row from a
different MAJOR version than the one the serving model was trained with, and
leaves that PR unranked with `invalid_input`.

## What it does with an event

| Event | Result |
| --- | --- |
| `opened`, `synchronize`, `reopened` or `ready_for_review` on an open PR | Mined at the event's head commit and published |
| `edited`, `labeled`, `ci_completed` | Acknowledged; nothing published yet |
| The same delivery ID again | The stored message is published again, not mined again |
| The PR is already closed, or gone | Skipped |
| GitHub or git unreachable, rate limited | Retried; on the third delivery logged and acknowledged, and the PR stays unranked |
| The row breaks its contract | Logged as an error and not published: that is a bug |

The diff mined is the PR at the event's head commit against where it forked
from its base. For an `opened` event that is exactly the at-open state the
model was trained on (ADR 0010).

## What it never does

- **It never calls an LLM**, and never runs Semgrep, OSV or SZZ.
  `disabled_sources` is always `["llm", "semgrep", "osv"]`.
- **It never sends a diff anywhere.** Only the row (numbers and flags) is
  published.
- **It never fills a gap with zero.** An open PR's outcome fields are null,
  and any column whose input is missing stays null.

## Known gaps

- Repository copies live in the pod's temporary disk, so a new pod clones
  each repository again before its first PR.
- The maintainer and repository-wide columns (for example
  `repo_outside_merge_rate`) need the history state a batch run keeps. Until
  that state is written for live repositories, those columns are null for
  live rows while training rows had them. The model accepts nulls, but this is
  a gap between training and serving (ADR 0027, Open).

The full list of settings, metrics and columns is in
`services/pr-miner/README.md`. The miner itself is documented on
[Repo miner](/docs/architecture/repo-miner).
