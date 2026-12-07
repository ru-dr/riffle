| Term | Meaning here |
| --- | --- |
| **Tenant** | One GitHub App installation. It has its own repository layers, data and metrics |
| **Rank band** | The three-way output: `senior_recommended`, `review_first`, `standard`. See [Rank bands](/docs/concepts/rank-bands) |
| **Holdout** | The share of pull requests left unranked, in FIFO order, to measure Riffle's lift against the queue you would otherwise have had |
| **Global model** | The gradient-boosted model that serves every repository from its first pull request. See [The model](/docs/concepts/model) |
| **Repository layer** | A lightweight per-repository adjustment fitted on that repository's mature outcomes |
| **Layer weight** | How much the repository layer counts. Starts at `0.0` and grows with mature labels |
| **Mature label** | An outcome whose observation window has closed, so it can be learned from. See [Labels and maturity](/docs/concepts/labels) |
| **Promotion** | Moving a newly trained model into serving after it beats its predecessor on the tenant's holdout. A served model that does worse on live outcomes than in validation is rolled back automatically (`model.lifecycle.auto_rollback` in the rules, ADR 0037) |
| **Fallback** | Serving the global model alone when a repository layer is missing or underperforms |
| **Drift** | How far a repository's recent pull requests have moved from the ones before them: the population stability index (PSI) of the predicted outcomes and of the model's most important inputs, the last 7 days against the 90 before (`monitoring.drift` in the settings). Checked daily with live calibration and skill; a drifted repository's own model can be retrained at once (ADR 0037). The global model's drift is the same measure pooled over every tenant, and can retrain it (ADR 0047) |
| **Delivery ID** | GitHub's `X-GitHub-Delivery` header — the idempotency key for a pull request's whole journey |
| **Model version** | The pinned identity of everything that produced a score: model, layer, feature extractor and rules hash |
| **Shadow mode** | Scoring and learning without posting anything, for evaluating Riffle before it touches a queue |
