| Term | Meaning here |
| --- | --- |
| **Tenant** | One GitHub App installation. It has its own repository models, data and metrics |
| **Rank band** | The three-way output: `senior_recommended`, `review_first`, `standard`. See [Rank bands](/docs/concepts/rank-bands) |
| **Holdout** | The share of pull requests the settings reserve (`rank_bands.holdout_fraction`) to be left unranked, in FIFO order, to measure Riffle's lift against the queue you would otherwise have had. Not applied by the scorer yet |
| **Global model** | The model that serves every repository from its first pull request, trained on the public data release. See [The model](/docs/concepts/model) |
| **Repository model** | A repository's own model: the global champion continued on that repository's pull requests, recalibrated on its held-out rows. Serves only once it beats the global model. See [The model](/docs/concepts/model) |
| **Mature label** | An outcome whose observation window has closed, so it can be learned from. See [Labels and maturity](/docs/concepts/labels) |
| **Promotion** | Moving a newly trained model version into serving (`@champion`) after it is found no worse than the one it replaces. A repository's own model that does worse on live outcomes than in validation is rolled back automatically (`model.lifecycle.auto_rollback` in the rules); for the global model this is off unless the operator sets `RIFFLE_GLOBAL_AUTO_ROLLBACK`. See [Model lifecycle](/docs/architecture/model-lifecycle) |
| **Fallback** | Serving the global model when a repository has no model of its own, or its own model is not promoted |
| **Drift** | How far a repository's recent pull requests have moved from the ones before them: the population stability index (PSI) of the predicted outcomes and of the model's most important inputs, the last 7 days against the 90 before (`monitoring.drift` in the settings). Checked daily with live calibration and skill; a drifted repository's own model can be retrained at once |
| **Delivery ID** | GitHub's `X-GitHub-Delivery` header — the idempotency key for a pull request's whole journey |
| **Model version** | The pinned identity of the model that produced a score, recorded with every result |
| **Shadow mode** | Scoring and learning without posting anything, for evaluating Riffle before it touches a queue |
| **History backfill** | Mining a newly enabled repository's recent closed pull requests into its history. See [History backfill](/docs/architecture/backfill) |
