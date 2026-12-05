# services

Independently deployable services. Each boundary is a place where the
failure mode changes — that is why they are separate processes and not modules.

| Service | Language | Responsibility | Allowed to fail? |
| --- | --- | --- | --- |
| [`intake`](intake) | Go | Verify, dedupe, publish, 200 inside 10s | No — GitHub gives us 10 seconds |
| [`pr-miner`](pr-miner) | Python | The PR as a row of the miner's dataset, made by the miner's code (ADR 0027) | Slow is fine (seconds to minutes per PR); a failure is retried |
| [`scorer`](scorer) | Python | History, model, ranking, write the result | No — an unranked PR is a broken promise |
| [`scorelog-writer`](scorelog-writer) | Python | The score log: `score-log` to Parquet per tenant and day, encrypted with the tenant's key (ADR 0024, 0028) | Yes — rows wait in the queue; scores are not affected |
| [`outcome-labeler`](outcome-labeler) | Python | Outcome events to the label columns of `mined_prs`, with the repo miner's label code (ADR 0033) | Yes — events wait in the queue; labels arrive later |
| [`explainer`](explainer) | Python | Optional AI summary of a score's reasons (ADR 0034) | Yes — degrades quality only |
| [`app-github`](app-github) | Python | The PR's band as a neutral check run named Riffle (ADR 0020) | Yes — the queue and the dashboard still have the rank; checks catch up on redelivery |
| [`app`](app) | TypeScript | Dashboard and the installation worker (`tenants`, `repos`); the optional PR comment is not built yet | No |
| [`trainer`](trainer) | Python | Repo models on request and from the daily `retrain-models` job (ADR 0037); never promotes | Yes — the current model keeps serving |

Everything crossing a service boundary is defined in [`contracts/`](../contracts).
No service reaches into another's storage. How they run together, and the runbooks, are in
[`docs/handbook.md`](../docs/handbook.md).
