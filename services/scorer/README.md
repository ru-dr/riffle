# scorer (Python)

Ranks each live PR with the outcome model (setup G, ADR 0023). It reads `PrFeatures`
(`contracts/pr_features.schema.json`): the PR as a row of the miner's dataset table, made by the
pr-miner with the miner's own code (ADR 0027). It adds the repo's earlier rows from `mined_prs`
(ADR 0029), builds the model's 161 inputs with the training code, scores with the repo's own model or
the global one, ranks, stores the result in `score_results` and publishes `ScoreResult` and `ScoreLog`.

```
pr-features ─► scorer ─┬─ mined_prs (Postgres)  the repo's earlier PRs, the rows the trainer trains on
                       ├─ models in memory ◄── MLflow: riffle-outcome-<owner>-<repo>@champion, else
                       │                        riffle-outcome-setup-g@champion; checked every minute
                       ├─ score_results (Postgres, key delivery_id)
                       └─► score-results, score-log
```

The repo's org_config `mode` (Settings, General, merged with the org's and the repo's `.github/riffle.yml` like the
ranking settings, cached a minute) is carried on every `ScoreResult` as `mode`. `shadow` scores, stores and logs
exactly as `active`; only app-github reads it, and posts nothing. `off` stores and publishes the PR unranked with
`mode_off` (still listed). Settings that cannot be read, or are invalid, give `active`: today's behaviour.

Invariants:
- **Same model code and inputs as training.** The 30 history features come from
  `pipelines/training/outcome_features.py`, the file the training image uses. The model-running
  functions in `scorer/predict.py` are the training notebook's, copied because the notebook source
  is a template that cannot be imported. The model libraries have the training image's versions.
  `tests/test_same_as_training.py` fails if either one drifts.
- **Idempotent per `delivery_id`.** The row is stored before it is published. A redelivered message
  republishes the stored ScoreResult and is never scored again.
- **The model's inputs are never stored in Postgres** (ADR 0024: they would grow the transactional
  store without bound). They go only to the score log. A republished score therefore sends no score
  log row; that loss is counted in `riffle_score_log_dropped_total`.
- **One pinned model per request.** A request keeps the model it started with, and a new champion is
  swapped in whole. `model_version` is `<model>/<version>/<bundle>`, for example
  `riffle-outcome-setup-g/7/new_repos` or `riffle-outcome-acme-corp-payments/3/seen_repos`, and the
  row's `miner_version` is stored with it.

## Which model scores a repo

The same rule as the trainer (`services/trainer`), which resolves it through `riffle_scorer.registry`:

1. The repo's own model, `riffle-outcome-<owner>-<repo>@champion` (pro plan only): the global model
   continued on that repo's PRs by the trainer, scored with its `seen_repos` bundle. `layer_weight`
   is 1.
2. Otherwise the global model, `riffle-outcome-setup-g@champion`, with its `new_repos` bundle.
   `layer_weight` is 0.

The global model is loaded at start; a repo model when that repo's first PR arrives. Each is checked
again every `MODEL_CHECK_SECONDS`; at most `MAX_REPO_MODELS` repo models are kept. If MLflow is down,
the loaded model stays; a repo with none loaded is scored by the global model. A version's files are
found by their `meta.json`, so a repo version holding only `seen_repos/` loads too. What becomes
`@champion` is decided by the daily promoter (ADR 0030): a version serves only if it is not worse
than the one it replaces, and a repo model only if it beats the global model on the same rows.

## Plans

Each tenant is on `free` or `pro` (`tenants.plan`, default `free`). What a plan gets is defined once, in
the view `plan_entitlements` (`infra/db/migrations/20261204000001_tenant_plan.sql`); `scorer/plans.py`
reads it with the tenant's row and caches it per tenant for `PLAN_CACHE_SECONDS`.

| Plan | Model | Repositories ranked |
| --- | --- | --- |
| `free` | the global model only, even when the repo has its own | 5 of the repos with ranking on (`repos.enabled`): those that had a PR ranked first, then the earliest added; the others are unranked with `plan_limit` |
| `pro` | the repo's own model when one is registered, else the global one | all |

Fail open: a tenant with no row is on `free`; if the plan cannot be read, the PR is scored with the
global model and no repository is held back. There is no billing yet: an admin sets a plan by hand,

```sql
UPDATE tenants SET plan = 'pro' WHERE tenant_id = '<installation id>';
```

and the scorer picks it up within `PLAN_CACHE_SECONDS`. Billing (Stripe) will own the column later.

On a model the trainer produced (both bundle kinds), this scorer and `riffle_scorer.bundle` give identical
probabilities (checked on 60 PRs, difference 0).
- **Point in time.** Only PRs that closed before this PR opened count in its history
  (`build_features`).
- **Fail open.** A PR is always stored and published: ranked, or unranked with a reason.
- **The LLM is never on this path.** `ScoreResult.explanation` stays null.
- **Reasons after the score, never before it** (ADR 0034). Once a ranked score is stored and
  published, `scorer/explain.py` writes its top 5 SHAP reasons to `explanations`: LightGBM's exact
  TreeSHAP on the outcome member, averaged over seeds, on exactly the encoded row the score used,
  each turned into a sentence from a table of templates (a generic `<input> = <value>` line for the
  rest; an unknown value says "unknown"). It runs in a small pool and the scorer waits at most
  `EXPLAIN_TIMEOUT_SECONDS` (2); a failure is logged and counted
  (`riffle_scorer_explanations_total{result}`) and never changes the score or the acknowledgement.
  `EXPLAIN=false` turns it off. The optional AI summary is the explainer's (`services/explainer`).
- **Attribution with the reasons** (ADR 0035). The same job stores `explanations.attribution`:
  the member's SHAP values carried from log-odds to the three probabilities (integrated gradients
  of the softmax, 64 steps) and to the rank, as `base` (a typical PR) + the top 20 inputs + the
  rest + `blend` (the other members and the calibration) = the stored score, exactly. Every
  input's rank part is kept as arrays (`all`), never its value (ADR 0024). It reads the stored
  score and never changes it; if it fails, the reasons are stored without it.
- **Fair shares.** At most `TENANT_MAX_IN_FLIGHT` messages of one tenant are scored at once. A tenant
  over its share has its message redelivered after the subscription's backoff.

## What happens to a message

| Case | Result |
| --- | --- |
| An outside contributor's PR, with a model loaded | Ranked: `rank_score`, `rank_band`, the probabilities, and the 161 inputs in the score log |
| A bot or a confirmed maintainer | Unranked, `not_outside_contributor`. The model is trained and evaluated on outside contributors only |
| A repo an admin turned off on the dashboard's Settings page (`repos.enabled = false`) | Unranked, `repo_disabled`. Still scored, stored and shown |
| A repo outside the tenant's plan limit (free: the 6th repo added and later, of those turned on) | Unranked, `plan_limit`. Still stored and shown |
| No model yet (none uploaded, or MLflow never answered) | Unranked, `model_unavailable` |
| The row breaks its contract, or comes from a miner MAJOR version other than the model's `miner_version` tag | Unranked, `invalid_input` |
| Scoring raises (for example, Postgres cannot be read for the history) | Retried. On the 3rd delivery: unranked, `scoring_failed` |
| Postgres down, or `score-results` cannot be published | Not acknowledged, redelivered. After 5 deliveries the message goes to the dead-letter topic and is kept for 7 days |
| `score-log` cannot be published | The score still goes out. The log row is dropped and counted (`riffle_score_log_dropped_total`): logging is never on the scoring path (ADR 0024) |
| Not JSON, or no ids | Dropped and logged |

## Settings

An installation's admins edit its settings on the dashboard (ADR 0036); `scorer/settings.py` reads them
as the tenant (row-level security), caches them per tenant for `SETTINGS_CACHE_SECONDS`, and checks the
document against `contracts/org_config.schema.json` (copied into the image) and its code checks. They
change the order and the bands only, never the model's inputs.

| Setting | Stored in | Default (`org_config` 5.1) |
| --- | --- | --- |
| Ranking mode | `tenant_settings.config` `ranking.mode` | `merge_first` |
| Senior review share | `rank_bands.percentile.senior_recommended_top_fraction` | 0.05 |
| Review first share | `rank_bands.percentile.review_first_top_fraction` | 0.2 |
| Scored PRs before bands start | `rank_bands.min_scored_prs` | 20 |
| Repository on/off | `repos.enabled` | on |

**Ranking:** `merge_first`: `rank_score = p_lands_clean + 0.6 × p_lands_after_rework`.
`risk_first`: `rank_score = p_merge × p_label_bad` (`p_label_bad` is P(revert or hotfix | merged)); a
prediction without `p_label_bad` falls back to `merge_first` and the score records that mode. Only
`merge_first` scores get SHAP reasons: `explain.py` explains that formula.
**Bands** are cut from the latest score of each other PR of the repo in the last 90 days in the same
mode: the top `senior_recommended_top_fraction` `senior_recommended`, the top
`review_first_top_fraction` `review_first`, the rest `standard`. With fewer than `min_scored_prs` such
scores the band is `standard`, so a change of mode restarts the bands.

Fail open: no row, an invalid document or a failed read give the defaults (a failed read is not
cached, and no repository is turned off then); scoring never waits for settings.

## Uploading the model

The model is not in the image. The scorer downloads the version that the alias `champion` points
to, through the MLflow server. `register_model.py` uploads both folders (`seen_repos`, `new_repos`)
after the gates pass, and `promote.py` makes the version `champion` (ADR 0030):

```bash
kubectl -n riffle-ml port-forward svc/mlflow 5000:5000 &
cd pipelines/training/outcome
python register_model.py --tracking-uri http://localhost:5000 --note "first upload"
python promote.py --tracking-uri http://localhost:5000 --apply      # or wait for the daily promote-models run
```

Then set the tag `miner_version` on that model version in the MLflow UI (Models >
riffle-outcome-setup-g > the version). Use the miner version the training data was mined with, for
example `7.2.2`. The scorer then refuses rows from another miner MAJOR version. Without the tag,
the version is recorded but not checked. Within a minute the scorer logs `model in service` and
`riffle_scorer_model_info` shows the new version. `python promote.py --rollback riffle-outcome-setup-g --apply`
points `champion` back to the previous version.

## Configuration

In the cluster every value comes from `riffle-platform-settings` (made by Terraform), the chart, or
the Application (`infra/k8s/apps/staging/21-scorer.yaml`).

| Variable | Source in the cluster | Default |
| --- | --- | --- |
| `PUBSUB_PROJECT_ID` | settings | required |
| `SUBSCRIPTION_SCORER_PR_FEATURES` | settings (`riffle-staging-scorer-pr-features`) | required |
| `TOPIC_SCORE_RESULTS`, `TOPIC_SCORE_LOG` | settings | required |
| `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_NAME` | the chart (`cloudSql.enabled`: Cloud SQL Proxy sidecar, IAM login) and settings | `127.0.0.1`, `5432`, required, required |
| `MLFLOW_TRACKING_URI` | Application | `http://mlflow.riffle-ml.svc:5000` |
| `MODEL_NAME`, `MODEL_ALIAS`, `MODEL_VARIANT` | Application | `riffle-outcome-setup-g`, `champion`, `new_repos` |
| `REPO_MODEL_TEMPLATE`, `REPO_MODEL_VARIANT` | Application | `riffle-outcome-{owner}-{repo}` (empty: repo models off), `seen_repos` |
| `MAX_REPO_MODELS` | — | `8` |
| `HISTORY_DAYS` | — | `365` (the trainer's `RIFFLE_HISTORY_DAYS`) |
| `MODEL_CHECK_SECONDS` | — | `60` |
| `MODEL_FIRST_WAIT_SECONDS` | — | `300` (how long the first model check may take before messages are pulled) |
| `WORKERS`, `TENANT_MAX_IN_FLIGHT` | Application | `16`, `WORKERS / 4` |
| `HISTORY_CACHE_SECONDS` | — | `300` |
| `PLAN_CACHE_SECONDS` | — | `300` (how soon a plan change by hand takes effect) |
| `SETTINGS_CACHE_SECONDS` | — | `60` (how soon a change on the Settings page takes effect) |
| `HEALTH_PORT`, `METRICS_PORT` | — | `8080`, `9090` |

Google credentials come from Workload Identity: the pod runs as the `scorer` service account. It may
read the `pr-features` subscription, publish `score-results` and `score-log`, and log in to Cloud
SQL. It has no GitHub key, no bucket access and no tenant key.

Ports: `8080` serves `GET /healthz` and `GET /readyz`. `/readyz` turns ready once the first model
check is done and messages are being pulled. `9090` (named `metrics`) serves `GET /metrics`:
- `riffle_scorer_messages_total{tenant,result}`
- `riffle_scorer_latency_seconds{result}`
- `riffle_scorer_model_info{model_version,miner_version}`
- `riffle_scorer_fair_share_deferred_total{tenant}`
- `riffle_score_log_dropped_total` (score log rows not published, ADR 0024)

Logs are JSON lines on stdout, with `delivery_id` and `tenant_id`.

## Build, test, deploy

```bash
pip install -r requirements.txt -r requirements-dev.txt
python -m pytest tests -q          # the Postgres tests skip without SCORER_TEST_DATABASE_URL (see tests/test_store_postgres.py)
RIFFLE_MODEL_DIR=../../pipelines/training/outcome/models python -m pytest tests -q   # also scores the fixture with the trained model
```

| Step | Where |
| --- | --- |
| Tests | CI job `scorer`, with a Postgres service for the store tests |
| Image | `.github/workflows/images.yml` builds `services/scorer/Dockerfile` from the repo root. On `main` it pushes `…/scorer:sha-<commit>` |
| Deploy | `infra/k8s/apps/staging/21-scorer.yaml`, with the shared chart. Put the new tag in `image.tag`. KEDA scales it on the `scorer-pr-features` backlog |
| Test without the pr-miner | Publish the fixture to `pr-features` (below) |

The installation must have a row in `tenants` (`score_results.tenant_id` references it). The tenant
workflow will make it; until that is built, add the row as a database admin. Then:

```bash
gcloud pubsub topics publish riffle-staging-pr-features \
  --message="$(jq -c '.delivery_id = "test-'"$(date +%s)"'"' fixtures/pr_features/pull_request.opened.json)" \
  --ordering-key="48213/acme-corp/payments#42" \
  --attribute=tenant_id=48213,schema=pr_features/1.0
kubectl -n riffle-serving logs deploy/scorer -c scorer | grep '"scored"'
# → {"msg": "scored", "result": "ranked", "model_version": "riffle-outcome-setup-g/1/new_repos", ...}
```

| File | |
| --- | --- |
| `scorer/__main__.py` | The process: model checks, the Pub/Sub consumer with fair shares, health and metrics |
| `scorer/scoring.py` | One message: checks, fail open, store then publish, the outgoing messages |
| `scorer/predict.py` | The training notebook's model code, and scoring one PR with its history |
| `scorer/models.py` | The repo's own champion or the global one from MLflow, in memory, swapped whole |
| `scorer/plans.py` | The tenant's plan and its entitlements (`plan_entitlements`), cached |
| `scorer/history.py` | The repo's earlier rows from `mined_prs` (tenant rows and the public corpus) |
| `scorer/ranking.py` | `rank_score` (both modes) and bands |
| `scorer/settings.py` | The tenant's settings and repositories turned off (ADR 0036) |
| `scorer/store.py` | `score_results`, with row-level security |
| `tests/tiny_bundle.py` | A tiny model in the exact saved format, for the tests |

## `riffle_scorer/`: the trainer's model library

`riffle_scorer/` is not part of this service and is not in its image. It holds the model library the trainer
(`services/trainer`) builds on: `bundle.py` loads a saved bundle and computes the probabilities, `registry.py`
resolves `@champion` the same way `scorer/models.py` does. The HTTP inference API that used to live here was
never deployed and has been removed; a synchronous endpoint, if one is needed, belongs in this service so it
reuses the history, storage and idempotency above.

## Not done yet

- **Nothing writes tenant rows of `mined_prs` yet.** The pr-miner at close and the install backfill
  are not built; the outcome labeler (ADR 0033) only updates rows that exist. Until then only a
  repo in the public corpus has history.
- **The `holdout_fraction` of `org_config`** (PRs left unranked to measure lift) is not applied.
- **No per-tenant settings** yet: the config compiler is not built.
- **The Pub/Sub wiring** (subscribe, ack, publish) is covered by unit tests with fakes, not by a run
  against Pub/Sub. MLflow loading was checked against a real MLflow 3.18 server, and the store
  against a real Postgres 17 with the migrations.
