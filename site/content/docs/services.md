Riffle is a set of independently deployable services joined by Pub/Sub. Each
boundary is a place where the failure mode changes, which is why they are
separate processes, and why no service reaches into another's storage.

| Service | Language | Owns | Allowed to fail? |
| --- | --- | --- | --- |
| `intake` | Go | Webhook verification, deduplication, publishing | No: GitHub allows 10 seconds |
| `pr-miner` | Python | The PR as a row of the miner's dataset, made by the miner's own code; the history backfill | Slow is fine; a failure is retried, then the PR is left unranked |
| `scorer` | Python | History, model, ranking, writing the result, SHAP reasons | No: an unranked PR is a broken promise |
| `scorelog-writer` | Python | The score log, encrypted per tenant | Yes: rows wait in the queue |
| `outcome-labeler` | Python | What happened to each PR, as labels in `mined_prs` | Yes: labels arrive later |
| `explainer` | Python | Optional AI summary of a score's reasons, on demand | Yes: degrades quality only |
| `app-github` | Python | The band as a neutral check run on the PR, and the optional band comment | Yes: checks catch up on redelivery |
| `app` | TypeScript | The dashboard and the installation worker | No |
| `trainer` | Python | Repo models on request and on schedule | Yes: the current model keeps serving |

Everything that crosses a boundary is defined in [contracts](/docs/architecture/contracts).
Each service's README in `services/` lists its settings, metrics and how
to run it.

## intake

The webhook front door. It verifies the GitHub signature, claims the
delivery in Redis, publishes a message, and returns inside ten seconds. No
database writes, no feature extraction, no outbound calls to GitHub. It
publishes three kinds of message: `PrEvent` on `pr-events` (a PR opened, pushed
to, reopened, marked ready for review, edited or labelled, or a check suite
completed on its commit), `OutcomeEvent` on `outcome-events` (a PR closed or reopened, a
push or CI run on the default branch) and `InstallationEvent` on
`installation-events`. If Redis is down it publishes anyway: a duplicate is
caught by the scorer, a lost PR is not.

## pr-miner

Turns each `PrEvent` into the row the model was trained on, with the repo
miner's own code, and publishes it as `PrFeatures`. The LLM, Semgrep, OSV and
SZZ are off, and only the row leaves the service, never the diff. See
[PR miner](/docs/architecture/pr-miner).

## scorer

Reads `PrFeatures`, adds the repository's earlier PRs from `mined_prs`, builds
the model's 161 inputs with the training code, and scores with the
repository's own model when it has one or the global model otherwise. It
stores the result in `score_results`, publishes `ScoreResult` and `ScoreLog`,
then writes the score's top SHAP reasons and an attribution to
`explanations`. The model is pinned per request and swapped whole. If scoring
fails, the pull request is still stored and shown, unranked with a reason.
Each repository's settings (the dashboard's, merged with the organisation's
and the repository's `.github/riffle.yml`) decide the ranking order, the band
shares and the mode: in `off` mode a PR is stored unranked with `mode_off`
before any model runs, and the mode travels on the `ScoreResult`.

## scorelog-writer

Writes every score, with the inputs the model saw, as Parquet files per
tenant and day, each encrypted with that tenant's own data key. Logging is
never on the scoring path: the scorer publishes and moves on, and the writer
catches up. The inputs are never stored in Postgres.

## outcome-labeler

Reads `OutcomeEvent`s and writes what happened to each PR (merged or not and
why, reverted, hotfixed, broke CI) into the label columns of `mined_prs`, with
the repo miner's own label rules. See [Outcome labeller](/docs/architecture/outcome-labeler).

## explainer

Optional and off by default. When someone clicks "Ask AI" on the PR page of an
installation that opted in, it reads the reasons and attribution the scorer
wrote, the PR's title and a size-capped, redacted diff, and asks an LLM for a
short summary and review checklist. See [Explanations](/docs/concepts/explanations).

## app-github

Posts one check run named Riffle on each PR's head commit, always neutral,
showing the band only. An unranked PR gets a neutral check that
says why. Optionally (off by default) it also keeps one comment on the PR
with the band and a dashboard link. In shadow or off mode it posts nothing.
See [GitHub App](/docs/integrations/github).

## app

The dashboard (`app-dashboard`) and the installation worker
(`app-installations`), one image. The worker keeps the `tenants` and `repos`
rows in step with GitHub, and reads each `.github/riffle.yml` into
`repo_settings` on install and on pushes to the default branch; the dashboard
shows the ranked queue (updated live), each PR's reasons and history, and the
Settings page. See [Dashboard](/docs/architecture/dashboard).

## trainer

Continues the global model on one repository's PRs to make that repository's
own model, on request or when the daily health check marks it due. It never
promotes a version itself. See [Model lifecycle](/docs/architecture/model-lifecycle).

## Scheduled jobs

| Job | When | What it does |
| --- | --- | --- |
| `repo-backfill` | Every 5 minutes | Mines a newly enabled repository's recent history and rescores its open PRs, with the pr-miner image. See [History backfill](/docs/architecture/backfill) |
| `model-health`, `promote-models`, `retrain-models` | Daily | Drift and live skill, promotion and rollback, retraining of due repository models |
| `retrain-dispatch` | Hourly | Starts a retrain Job when someone pressed "Retrain now"; otherwise nothing runs |
| `global-training` | Weekly, once a data release is published | Trains the global model |

See [Model lifecycle](/docs/architecture/model-lifecycle).

## Supporting infrastructure

| Component | Used for |
| --- | --- |
| Postgres (Cloud SQL) | Tenants, repositories, settings, scores, explanations, mined PR rows, model health; row-level security on every table |
| Redis (Memorystore) | intake's delivery claims |
| Pub/Sub | The event bus, with a dead-letter topic per subscription |
| MLflow | Model registry; `@champion` decides what serves |
| Kueue | The bounded pool every training Job goes through: regular nodes first, then Spot |
| Argo Workflows | Per-tenant workflow templates, such as `tenant-backfill` |
| KEDA | Scales the queue workers on their subscription's backlog |
| Argo CD | Deploys the cluster from git |
| Loki, Grafana, Alloy | Logs and dashboards |
