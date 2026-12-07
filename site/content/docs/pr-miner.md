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

- **It never runs Semgrep or SZZ.**
- **By default it never calls an LLM or OSV, and never sends a diff
  anywhere.** `disabled_sources` is `["llm", "semgrep", "osv"]` and only the
  row is published. An account that opts in to external enrichment (org_rules
  `model.enrichment`, Settings > External enrichment) gets the batch miner's LLM
  flags (Riffle's hosted LLM on Gonka, or its own OpenAI-compatible endpoint)
  and OSV lookups, with batch's scope and skip rules; `disabled_sources` is then
  `["semgrep"]`.
- **It never waits on the LLM.** A failed or slow call leaves the LLM columns
  null and sets `llm_status` to `fail`; the scorer then uses the git-only model,
  as it does for every account that has not opted in.
- **It never fills a gap with zero.** An open PR's outcome fields are null,
  and any column whose input is missing stays null.

## Repository-wide columns

The maintainer and repository-wide columns (for example
`repo_outside_merge_rate`) need the history state a batch run keeps. The
[history backfill](/docs/architecture/backfill) writes that state, with the
repository's earlier rows, to the snapshots bucket (`BUCKET_SNAPSHOTS`); the
pr-miner downloads it, so live rows get those columns from the batch miner's
own code, as training rows did (ADR 0044). Review history is not read live: it only
feeds later PRs' repository-wide columns, which come from that file. For a
repository not backfilled yet, or
without the bucket, the columns stay null: the model accepts nulls, and a null
is never turned into zero.

## Known limits

- Repository copies live in the pod's temporary disk, so a new pod clones
  each repository again before its first PR.
- One tenant's messages are handled one at a time (`TENANT_MAX_IN_FLIGHT`);
  more are redelivered later, so one busy installation cannot starve the
  rest.

The full list of settings, metrics and columns is in
`services/pr-miner/README.md`. The miner itself is documented on
[Repo miner](/docs/architecture/repo-miner).
