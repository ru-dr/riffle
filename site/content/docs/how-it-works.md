Every pull request crosses four services. Each boundary is a place where the
failure mode changes, which is why they are separate processes rather than
modules of one.

```mermaid
%% caption: One pull request through Riffle's four services
graph LR
  gh[GitHub] -->|webhook| intake["intake<br/>dedupe by delivery ID"]
  intake -->|PrEvent| scorer
  scorer --> app
  app --> queue[Review queue]
  scorer -.->|SHAP reasons| explanations[(explanations)]
  explainer -.->|optional AI summary| explanations
  explanations -.-> app
```

## One pull request, end to end

| Step | Where | What happens | Budget |
| --- | --- | --- | --- |
| 1 | `intake` | Verifies the webhook signature, deduplicates by delivery ID, publishes a `PrEvent` | 10 s, GitHub's limit |
| 2 | `scorer` | Extracts features, runs the global model plus the repository layer, writes a `ScoreResult` | Never lost |
| 3 | `scorer`, then `explainer` | After the score is out: the top SHAP reasons in plain words; an AI summary only when someone clicks "Ask AI" on the PR page of an installation that opted in | May fail; the rank stands |
| 4 | `app` | Places the PR in its band and posts the explanation | The only human surface |

## Why the boundaries fall where they do

**Intake must never be slow.** GitHub allows ten seconds for a webhook
response, so intake does four things and nothing else: verify, deduplicate,
publish, return `200`.

**Scoring must never be lost.** An unranked pull request is a broken promise,
so scoring is idempotent: the same delivery ID can never produce two scores.

**Explanation is allowed to fail.** After a score is stored and published,
the scorer writes its top SHAP reasons as template sentences and an
attribution, time-boxed; the dashboard draws the attribution as one radial
graph from every input through its group and the three outcomes to the rank,
whose parts add up exactly to the score (ADR 0035). The optional AI summary is written by the explainer only when someone clicks
"Ask AI" on the PR page, for installations that opted in (ADR 0038). Either can be missing and the rank is still valid. Reasons are
shown only on the dashboard, never on GitHub (ADR 0020).

## What each pull request produces

```json
{
  "delivery_id": "8f2c…a91",
  "pr_number": 2841,
  "risk_score": 0.81,
  "rank_band": "senior_recommended",
  "model_version": "v7",
  "explanation": "Touches a path this repository has reverted twice this quarter."
}
```

The full shape is on [Contracts](/docs/architecture/contracts).
