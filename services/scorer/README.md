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

The same rule as the trainer (`services/trainer`) and `riffle_scorer.registry` (the HTTP
inference API below):

1. The repo's own model, `riffle-outcome-<owner>-<repo>@champion` (paid plans): the global model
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

On a model the trainer produced (both bundle kinds), this scorer and `riffle_scorer` give identical
probabilities (checked on 60 PRs, difference 0).
- **Point in time.** Only PRs that closed before this PR opened count in its history
  (`build_features`).
- **Fail open.** A PR is always stored and published: ranked, or unranked with a reason.
- **The LLM is never on this path.** `explanation` stays null until the explainer is built.
- **Fair shares.** At most `TENANT_MAX_IN_FLIGHT` messages of one tenant are scored at once. A tenant
  over its share has its message redelivered after the subscription's backoff.

## What happens to a message

| Case | Result |
| --- | --- |
| An outside contributor's PR, with a model loaded | Ranked: `rank_score`, `rank_band`, the probabilities, and the 161 inputs in the score log |
| A bot or a confirmed maintainer | Unranked, `not_outside_contributor`. The model is trained and evaluated on outside contributors only |
| No model yet (none uploaded, or MLflow never answered) | Unranked, `model_unavailable` |
| The row breaks its contract, or comes from a miner MAJOR version other than the model's `miner_version` tag | Unranked, `invalid_input` |
| Scoring raises (for example, Postgres cannot be read for the history) | Retried. On the 3rd delivery: unranked, `scoring_failed` |
| Postgres down, or `score-results` cannot be published | Not acknowledged, redelivered. After 5 deliveries the message goes to the dead-letter topic and is kept for 7 days |
| `score-log` cannot be published | The score still goes out. The log row is dropped and counted (`riffle_score_log_dropped_total`): logging is never on the scoring path (ADR 0024) |
| Not JSON, or no ids | Dropped and logged |

**Ranking (merge_first):** `rank_score = p_lands_clean + 0.6 × p_lands_after_rework`.
**Bands** are cut from the latest score of each other PR of the repo in the last 90 days, using the
`org_config` defaults: top 5% `senior_recommended`, top 20% `review_first`, the rest `standard`.
With fewer than 20 such scores the band is `standard`. Per-tenant settings come with the config
compiler; until then every tenant gets the defaults.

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
| `scorer/history.py` | The repo's earlier rows from `mined_prs` (tenant rows and the public corpus) |
| `scorer/ranking.py` | `rank_score` and bands |
| `scorer/store.py` | `score_results`, with row-level security |
| `tests/tiny_bundle.py` | A tiny model in the exact saved format, for the tests |

## HTTP inference API (`riffle_scorer`)

This directory holds two packages. `scorer/` (above) is the Pub/Sub service deployed in the cluster;
`riffle_scorer/` is an HTTP inference API over the same model, built by `infra/docker/outcome-inference`.

`riffle_scorer` serves the at-open outcome model (ADR 0023) over HTTP. The caller sends a mined feature row — the
repo miner's output for one PR as it opened, plus that PR's history features — and gets back the probability
columns of the team's output contract.

```bash
MLFLOW_TRACKING_URI=http://localhost:5000 uvicorn riffle_scorer.api:app --port 8080
```

| Route | What it does |
| --- | --- |
| `POST /inference` | One PR (`{"pr": {...}}`) or many (`{"prs": [...]}`) -> probabilities |
| `GET /features` | What a request must carry, from the model that serves `?repo=` |
| `GET /health` | Registry, alias, cache and loaded bundles; 503 when the registry is unreachable |
| `GET /ready` | 200 once a model has been resolved at least once |
| `GET /metrics` | Prometheus counters: `riffle_scorer_requests_total`, `riffle_scorer_rows_total{result=...}`, `riffle_scorer_model_errors_total`, `riffle_scorer_seconds_total`, `riffle_scorer_models_loaded` |
| `POST /reload` | Forget the loaded bundles and resolve `@champion` again, after a retrain |

### What the service does, and what it does not

| Step | Where |
| --- | --- |
| The miner's columns for a live PR (`LA`, `EXP`, hotspots, LLM answers, scanners) | The caller, from the repo miner pipeline |
| The 23 history features (`ah_*`, `rh*`) | The caller: they describe the author's and the repo's earlier PRs, which one request does not contain |
| The consolidated columns (`c_churn`, `c_delete_share`, `c_llm_flags` …) | Here, with the same code training used |
| Encoding, blank rules, the model's category levels | Here |
| Resolving `@champion`, downloading and caching the model | Here |
| Three members per seed, calibration, blend, reasons, post-merge labels | Here |
| Banding and ranking the queue | The caller |

### The request

`GET /features` is the authoritative list: the model's own feature list minus the columns built here, plus the
three identifiers (for the current global model, 157 fields). A value may be `null` — the miner leaves real blanks
and the model was trained with them — but the key must be there. A key that is absent is treated as a caller
mistake and the row is refused, rather than read as an unknown value. `RIFFLE_ALLOW_PARTIAL=1` relaxes this to the
identifiers and the history only, for demos and debugging.

```jsonc
{
  "request_id": "d41f…",          // optional; the x-request-id header is used when absent
  "repo": "facebook/react",       // optional; taken from the first row
  "pr": {
    "repo": "facebook/react", "pr_number": 31422, "head_sha": "9f3c…",
    "created_at": "2026-11-28T09:14:00Z",
    "LA": 120, "LD": 30, "NF": 4, "ND": 2, "EXP": 11,           // the miner's columns
    "semantic_risk_1to5": null,                                 // a real blank: the LLM did not run
    "ah_n": 3, "ah_merged": 2, "rh90_n": 180, "rh_open_now": 42 // … the 23 history features
  }
}
```

### The response

One result per row, in the order sent, with the model that produced them. Field names match the training output,
so a score-log row (ADR 0024) or an evaluation file needs no renaming.

```jsonc
{
  "request_id": "d41f…",
  "model": {"name": "riffle-outcome-facebook-react", "version": "7", "alias": "champion",
            "bundle": "seen_repos", "source": "tenant", "cached": true,
            "extractor_version": "outcome_features@1"},
  "results": [{
    "repo": "facebook/react", "pr_number": 31422, "head_sha": "9f3c…", "scored": true,
    "outcome": {"p_clean": 0.214, "p_rework": 0.307, "p_nowhere": 0.479, "top": "goes_nowhere"},
    "nowhere_reason": {"p_reason_abandoned": 0.41, "…": 0.0},
    "close_reason": {"p_close_reason_abandoned": 0.39, "…": 0.0},
    "labels": {"p_label_merged": 0.521, "p_label_rework": 0.589, "p_label_bad": 0.0071, "…": 0.0},
    "latency_ms": 31.4
  }]
}
```

**Fail open.** A row that cannot be scored comes back as `"scored": false` with an `error` naming what was wrong,
still inside a 200, so the PR reaches the queue unranked. Only a request that reached no model at all is a 503 for
the caller to retry.

### Which model scores a repo

A repo on a paid plan has its own registered model — the global model recalibrated on that repo and retrained as
its outcomes mature — with `@champion` on the version in service. Everything else falls back to the global model.

1. `models:/riffle-outcome-{owner}-{repo}@champion`, if that model and alias exist.
2. Otherwise `models:/riffle-outcome-setup-g@champion`.

Versions are immutable, so each one is downloaded once into `RIFFLE_MODEL_CACHE` and reused across restarts when
the cache is a volume. Which version the alias points at is looked up again every `RIFFLE_CHAMPION_TTL` seconds,
and at once on `POST /reload`. A tenant model is scored with its `seen_repos` bundle and the global model with
`new_repos`, whose calibration was fitted on repos it had not seen; `RIFFLE_BUNDLE` overrides, and a version
holding a single bundle is used as it is.

### Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `MLFLOW_TRACKING_URI` | — | The registry. Required. |
| `RIFFLE_MODEL_TEMPLATE` | `riffle-outcome-{owner}-{repo}` | Per-repo model name |
| `RIFFLE_GLOBAL_MODEL` | `riffle-outcome-setup-g` | Fallback model |
| `RIFFLE_MODEL_ALIAS` | `champion` | Which version serves |
| `RIFFLE_MODEL_CACHE` | `/var/cache/riffle/models` | Downloaded versions |
| `RIFFLE_BUNDLE` | — | Force `seen_repos` or `new_repos` |
| `RIFFLE_CHAMPION_TTL` | `300` | Seconds between alias lookups |
| `RIFFLE_ALLOW_PARTIAL` | — | Accept rows missing the miner's columns (demos only) |
| `RIFFLE_WORKERS` | `2` | uvicorn workers (image only) |

### Container

```bash
docker build -f infra/docker/outcome-inference/Dockerfile -t riffle-scorer .
docker run --rm -p 8080:8080 -v riffle-models:/var/cache/riffle/models \
  -e MLFLOW_TRACKING_URI=http://host.docker.internal:5000 riffle-scorer
```

### Tests

```bash
python -m pytest services/scorer/tests -q
```

`tests/test_parity.py` is skipped unless `RIFFLE_MODELS`, `RIFFLE_DATA` and `RIFFLE_PARITY_PREDICTIONS` are set: it
scores PRs the notebook already scored and fails if any probability differs by more than 1e-6, which is what keeps
`bundle.py` and `pipeline.ipynb` from drifting apart.

## Not done yet

- **Nothing writes `mined_prs` yet.** The corpus load, the pr-miner at close, the install backfill
  and the outcome labeller are not built. Until then every repo scores as if it had no history.
- **The `holdout_fraction` of `org_config`** (PRs left unranked to measure lift) is not applied.
- **No per-tenant settings** yet: the config compiler is not built.
- **The Pub/Sub wiring** (subscribe, ack, publish) is covered by unit tests with fakes, not by a run
  against Pub/Sub. MLflow loading was checked against a real MLflow 3.18 server, and the store
  against a real Postgres 17 with the migrations.
