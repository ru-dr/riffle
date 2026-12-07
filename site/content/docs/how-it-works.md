Every pull request crosses several services joined by Pub/Sub. Each boundary
is a place where the failure mode changes, which is why they are separate
processes rather than modules of one.

```mermaid
%% caption: One pull request through Riffle
graph LR
  gh[GitHub] -->|webhook| intake["intake<br/>dedupe by delivery ID"]
  intake -->|PrEvent| miner["pr-miner<br/>the miner's row"]
  miner -->|PrFeatures| scorer
  scorer -->|ScoreResult| checks["app-github<br/>neutral check run"]
  scorer --> results[(score_results)]
  results --> dashboard[Dashboard queue]
  scorer -.->|ScoreLog| writer[scorelog-writer]
  scorer -.->|SHAP reasons| explanations[(explanations)]
  explainer -.->|optional AI summary| explanations
  explanations -.-> dashboard
```

## One pull request, end to end

| Step | Where | What happens | Budget |
| --- | --- | --- | --- |
| 1 | `intake` | Verifies the webhook signature, deduplicates by delivery ID, publishes a `PrEvent` | 10 s, GitHub's limit |
| 2 | `pr-miner` | Mines the PR at its head commit with the repo miner's own code, publishes the row as `PrFeatures` | Seconds to minutes; retried |
| 3 | `scorer` | Adds the repository's history, scores with its own model or the global one, ranks, stores and publishes a `ScoreResult` | Never lost |
| 4 | `scorer`, then `explainer` | After the score is out: the top SHAP reasons in plain words; an AI summary only when someone clicks "Ask AI" on the PR page of an installation that opted in | May fail; the rank stands |
| 5 | `app-github` | Posts the band as a neutral check run named Riffle, and optionally a band-only PR comment; nothing in shadow or off mode | Catches up on redelivery |
| 6 | Dashboard | Places the PR in the queue with its band, reasons and history; an open queue shows that it changed | The only place reasons are shown |

Later, when the PR closes and as commits land on the default branch, the
[outcome labeller](/docs/architecture/outcome-labeler) records what happened,
and the [model lifecycle](/docs/architecture/model-lifecycle) learns from it.

## Why the boundaries fall where they do

**Intake must never be slow.** GitHub allows ten seconds for a webhook
response, so intake does four things and nothing else: verify, deduplicate,
publish, return `200`. Mining the PR, which needs a clone and can take
minutes, happens behind the queue in the pr-miner.

**Scoring must never be lost.** An unranked pull request is a broken promise,
so scoring is idempotent: the same delivery ID can never produce two scores.

**Explanation is allowed to fail.** After a score is stored and published,
the scorer writes its top SHAP reasons as template sentences and an
attribution, time-boxed; the dashboard draws the attribution as a waterfall
from a typical PR's rank to this one's, whose parts add up exactly to the score (ADR 0035). The optional AI summary is written by the explainer only when someone clicks
"Ask AI" on the PR page, for installations that opted in (ADR 0038). Either can be missing and the rank is still valid. Reasons are
shown only on the dashboard, never on GitHub (ADR 0020).

## What each pull request produces

A `ScoreResult`, abridged (the probabilities below are illustrative):

```json
{
  "delivery_id": "8f2c…a91",
  "repo": "acme-corp/payments",
  "pr_number": 42,
  "p_lands_clean": 0.41,
  "p_lands_after_rework": 0.33,
  "p_goes_nowhere": 0.26,
  "rank_score": 0.608,
  "rank_mode": "merge_first",
  "rank_band": "review_first",
  "model_version": "riffle-outcome-setup-g/7/new_repos",
  "layer_weight": 0,
  "unranked_reason": null,
  "explanation": null
}
```

An unranked result has `rank_score` and `rank_band` null and
`unranked_reason` set; it is still stored and shown. The full shape is on
[Contracts](/docs/architecture/contracts).
