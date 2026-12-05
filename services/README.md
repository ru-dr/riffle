# services

Independently deployable services. Each one has its own README with how to run it, test it and configure it.

| Service | Language | Does | If it fails |
| --- | --- | --- | --- |
| [`intake`](intake) | Go | Verifies, dedupes and publishes GitHub webhooks; answers within 10 s | Webhooks are lost: must stay up |
| [`pr-miner`](pr-miner) | Python | Turns a PR event into the model's feature row (`pr-features`) | Retried; ranking is delayed |
| [`scorer`](scorer) | Python | Scores and ranks each PR with the registered model, stores the result | PRs stay unranked: must stay up |
| [`scorelog-writer`](scorelog-writer) | Python | Writes the score log as encrypted Parquet per tenant and day | Rows wait in the queue |
| [`outcome-labeler`](outcome-labeler) | Python | Turns outcome events (merge, revert, CI) into labels for training | Labels arrive later |
| [`explainer`](explainer) | Python | Optional LLM summary of a score's reasons | Quality only; scores unaffected |
| [`app-github`](app-github) | Python | Publishes each PR's band as a neutral GitHub check run | Checks catch up on redelivery |
| [`app`](app) | TypeScript | Dashboard and the installation worker (tenants and repos) | Dashboard down; ranking continues |
| [`trainer`](trainer) | Python | Trains per-repo models on request and on a schedule; never promotes | The current model keeps serving |

Messages that cross a service boundary are defined in [`contracts/`](../contracts). No service reaches into another
service's storage.
