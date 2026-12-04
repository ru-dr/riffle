# app (TypeScript)

The GitHub App and the Next.js dashboard: installation callbacks, PR comments,
and the queue UI. The check run with each PR's band is posted by
[`services/app-github`](../app-github) (Python), which reads `score-results`.

Reads `ScoreResult` (`contracts/score_result.schema.json`). A result with a
null `explanation` renders without one — it is still a valid rank.

Riffle reorders the queue. This service never merges a PR and never removes
one from review.

> Not scaffolded yet. `next` conventions in this repo differ from upstream
> defaults — read `node_modules/next/dist/docs/` before adding code here.
