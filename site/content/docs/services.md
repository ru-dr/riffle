Riffle is four independently deployable services. Each boundary is a place
where the failure mode changes — which is why they are separate processes, and
why no service reaches into another's storage.

| Service | Language | Owns | Allowed to fail? |
| --- | --- | --- | --- |
| `intake` | Go | Webhook verification, deduplication, publishing | No — GitHub allows 10 seconds |
| `scorer` | Python | Features, ranking, writing the result | No — an unranked PR is a broken promise |
| `explainer` | Python | Optional AI summary of a score's reasons | Yes — degrades quality only |
| `app` | TypeScript | GitHub App and dashboard | No |

Everything that crosses a boundary is defined in [contracts](/docs/architecture/contracts).

## intake

The webhook front door. It does four things and nothing else: verify the
GitHub signature, deduplicate on `X-GitHub-Delivery`, publish a `PrEvent`, and
return `200` inside ten seconds. No database writes, no feature extraction, no
outbound calls to GitHub.

## scorer

Consumes `PrEvent`, extracts features, ranks with the global model plus the
repository layer, and writes a `ScoreResult`. After the score is out it
writes the score's top SHAP reasons, in plain words, and an attribution (how
the rank was built from a typical PR's, per input and group, adding up to the
score) to `explanations`. The feature extractor and model version are resolved together
and pinned per request. If scoring fails, the pull request still reaches the
queue, unranked and flagged.

## explainer

Optional and off by default. For installations that opted in, it reads the
reasons and the attribution the scorer wrote, the PR's title and a size-capped,
redacted diff, and asks Claude for a 3-4 sentence summary and review checklist. Every number in the
answer must appear in its input, or nothing is stored. A per-tenant hourly
limit and a hard timeout apply; without it the dashboard shows the template
reasons and one sentence built from the numbers (ADRs 0034 and 0035).

## app

Talks to GitHub and to people: installation callbacks, check runs, pull
request comments, and the queue view. It reads `ScoreResult`; a result with a
`null` explanation renders without one and is still a valid rank.

The check run is built (`services/app-github`): one check named Riffle on each
PR's head commit, always neutral, showing the band only (ADR 0020). An unranked
PR gets a neutral check that says why.

## Supporting infrastructure

| Component | Used for |
| --- | --- |
| Postgres | Features, tenants, outcomes |
| Redis | Idempotency keys, inference cache |
| Pub/Sub | The event bus between intake and scorer |
| Airflow | Scheduled retraining |
| MLflow | Model registry |
| Kubernetes Jobs | Per-tenant training, under a bounded pool |
