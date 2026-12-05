# trainer (Python)

Trains the at-open outcome model (ADR 0023) on the latest PRs in the mined-data database and registers the result
in MLflow. It does not promote: a version is registered without an alias, and the registry decides what `@champion`
points at, which is where the gates (`pipelines/training/outcome/model_gates.py`) belong.

```bash
RIFFLE_DB_DSN=postgresql://riffle:***@localhost:5432/riffle \
MLFLOW_TRACKING_URI=http://localhost:5000 \
uvicorn riffle_trainer.api:app --port 8081
```

| Route | What it does |
| --- | --- |
| `POST /train` | Start a run; answers 202 with a job id |
| `GET /jobs` | The recent runs and whether one is going now |
| `GET /jobs/{id}` | One run: state, steps, validation scores, what was registered |
| `GET /health` | Whether the database and the registry are configured; 503 when not |
| `GET /metrics` | `riffle_trainer_jobs_total{state=...}`, `riffle_trainer_jobs_submitted_total`, `riffle_trainer_busy` |

## A run

```bash
curl -XPOST localhost:8081/train -H 'content-type: application/json' \
     -d '{"scope": "repo", "repo": "facebook/react", "tenant_id": "48213", "rows": 20000}'
# {"job": "7f2a91c0b4d3", "state": "queued", "queued_behind": false, "follow": "/jobs/7f2a91c0b4d3"}
```

In service the trainer trains **repo models only**, and only for tenants on the `pro` plan
(`plan_entitlements.repo_model`, migration `20261204000001`): a repo job for a free tenant, or one whose
plan cannot be read, is refused with 422, as the scorer would score that tenant with the global model
anyway. Set a plan by hand as an admin: `UPDATE tenants SET plan = 'pro' WHERE tenant_id = '<installation id>'`. The global model is trained by the weekly training CronJob
(`infra/k8s/platform/training`), whose versions carry the bias gates `promote.py` waits for (ADR 0030); a global
run here could register a version but never serve. `RIFFLE_ALLOW_GLOBAL=1` enables `"scope": "global"` for an
experiment.

| Field | Meaning |
| --- | --- |
| `rows` | How many of the latest PRs to train on |
| `scope` | `global` (fit from nothing) or `repo` (continue the global champion on that repo) |
| `repo` | `owner/name`, required when scope is `repo` |
| `tenant_id` | The installation whose PRs a repo run trains on; required when scope is `repo`, refused for `global`. Each read sets `app.tenant_id`, so row-level security shows that tenant's rows next to the public corpus (ADR 0029); a PR in both is read from the tenant's row |
| `seeds` | How many seeds to average; default 3 |
| `model` | Override the registered model name |
| `calibration` | `none` (default), `isotonic` or `platt`: an extra calibration fitted on the held-out rows and saved in the bundle as `post_calibration` (ADR 0037). The reported numbers are two-fold cross-fitted; `val_skill_before_calibration` is logged too |

### A global run, in order

1. **Read.** The latest `rows` PRs by `created_at`, through a server-side cursor in batches, each statement retried
   with a growing wait. Then the PRs of the same repos from the preceding `RIFFLE_HISTORY_DAYS` days.
2. **Build features** with `outcome_features.build_features`, the code training and serving share.
3. **Fit.** `seen_repos` and `new_repos`: LightGBM, XGBoost and logistic regression per seed, each calibrated on
   held-out rows and blended, plus the reason model and the post-merge label models.
4. **Save and check.** The bundle is written as the files the scorer reads, then loaded back with
   `riffle_scorer.bundle` and used to score the held-out rows, so the run reports real numbers and proves the
   files round trip.
5. **Register.** One MLflow run (what it read, what it fitted, the validation scores) and a new version of
   `riffle-outcome-setup-g`. No alias.

### A repo run

A repo does not get a model from nothing. Most repos have a few thousand PRs, too few to fit 161 features on, and
a model fitted on them alone would be worse than the global one it replaced. A repo run takes the global
`@champion` and continues it on that repo's PRs:

| Piece | What the run does |
| --- | --- |
| Features and category levels | the champion's, unchanged: continued training needs the same matrix |
| LightGBM, XGBoost | continued for `RIFFLE_TENANT_ROUNDS` more rounds at `RIFFLE_TENANT_LEARNING_RATE` |
| Logistic regression | kept: its coefficients are a whole-corpus fit, which one repo cannot improve |
| Calibration and blend | refitted on this repo's held-out rows, which is where most of the gain is |
| Reason model | continued when the repo has enough goes-nowhere PRs, else kept; recalibrated; no shrink, because a repo's own model is not meeting strangers |
| Post-merge labels | Platt refitted per label when the repo has enough observed positives, else the champion's |

Every step falls back to the champion's own version when the repo is too small for it, so a tenant model is never
worse-informed than the model it started from, and `GET /jobs/{id}` lists what was carried over. The run also
scores the champion on the same held-out rows, so the registry has something to compare the new version against
before it promotes anything. It is registered as `riffle-outcome-{owner}-{repo}`, with the base model and version
in its parameters.

### The history window

"The latest 50,000 PRs" is the training set, not everything that is read. `ah_*` and `rh*` count the author's and
the repo's earlier PRs, so a run that read only the newest rows would train on a world where every author is new
and every repo has no past. The older PRs of the same repos are therefore read as well and used to build history;
they are never trained on, and `GET /jobs/{id}` reports both counts.

### What a run refuses to do

- Train on fewer than `RIFFLE_MIN_TRAIN_PRS` usable rows (mature, outside contributor, exact at-open diff): a
  model fitted on almost nothing would still register and still look like a model.
- Promote itself. The version arrives with its numbers and no alias.
- Run two jobs at once: they would compete for the same cores.

### The table

The trainer reads `mined_prs`, created by the migration `infra/db/migrations/20261129000001_mined_prs.sql`
(ADR 0029): the miner's columns as `contracts/mined_dataset.schema.json` defines them, plus `tenant_id` for
row-level security, with the indexes the trainer's statements use. Every name is quoted, because 14 of the miner's columns
are mixed case (`LA`, `EXP`, `Entropy`, `NF` …) and Postgres folds an unquoted name to lower case; a feature
called `LA` cannot be found in a column called `la`, so those features would read as blank. The trainer puts the
names back when it meets such a table and says so in the job log, but the quotes are the place to get it right.

## Automatic retrains (ADR 0037)

```bash
python -m riffle_trainer.retrain            # what is due today
python -m riffle_trainer.retrain --apply    # train it (the daily retrain-models CronJob)
python -m riffle_trainer.retrain --apply --requested-only   # only "Retrain now" requests (a retrain-requests Job)
python -m riffle_trainer.dispatch           # starts a retrain-requests Job only when a request waits (hourly, ADR 0045)
```

The daily health job (`pipelines/training/outcome/health.py`) marks a repo due in that day's `model_health` row: on
its tenant's `model.lifecycle.retrain.schedule` with at least `min_new_outcomes` new outcomes, or at once when the
repo drifted. This job lists the active tenants (the `riffle_lifecycle` role), reads each tenant's due repos as that
tenant, and runs each as an ordinary repo run, in turn, with the tenant's `calibration.method`. It exits 1 when a
run failed. Every version is registered without an alias; `promote.py` decides.

"Retrain now" (ADR 0043): an admin of a Pro installation can ask for one repo's model to be retrained from the
dashboard's Model section, which inserts a `pending` row in `retrain_requests`. The job takes those first, before
the due repos: tenants take turns, one request each per round; a request is claimed (`running`) in one statement
with `SKIP LOCKED`, trained with reason `manual`, and ends `done` (with `registered_version`), `failed` or
`refused` (the trainer refused it, e.g. a plan without repo models). A repo both requested and due trains once. A
request still `running` after 5 hours lost its pod and is claimed again. With `--requested-only` (CronJob
`retrain-requests`) nothing due is trained. Moving a request along needs the role `riffle_retrain_worker`
(granted to the trainer login in `db-migrate/grants.sql`); the dashboard's login can only insert and read.

The dispatcher (ADR 0045, `riffle_trainer/dispatch.py`, CronJob `retrain-dispatch`, hourly) keeps an idle hour
cheap. The `retrain-requests` CronJob (8 CPU, 32 GiB, Kueue queue `training`, Spot) is suspended for good and is
only a template. Every hour a small pod (50m CPU, 192 MiB, no Kueue) lists the active tenants and, as each tenant,
counts the `retrain_requests` rows that could be claimed (pending, or running past the 5-hour lease in `claims.py`).
None: it exits 0 and starts nothing. Some: it creates one Job from the template, as
`kubectl create job --from=cronjob/retrain-requests` would (the template's labels, annotations and spec, an owner
reference to the CronJob, the name `retrain-requests-<unix time>`), unless a Job of that CronJob is still active
(waiting in Kueue or running); then it exits 0, because that Job claims every request before it ends. It talks to
the Kubernetes API with the pod's service-account token through the standard library only; a database or API
error exits 1. Its settings: `RIFFLE_DB_DSN`, `RIFFLE_DISPATCH_NAMESPACE` (default: the pod's namespace) and
`RIFFLE_DISPATCH_CRONJOB` (default `retrain-requests`).

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `RIFFLE_DB_DSN` | — | Postgres connection string. Required. |
| `RIFFLE_DB_TABLE` | `mined_prs` | Table or view of mined PR rows |
| `RIFFLE_DB_BATCH` | `5000` | Rows per fetch |
| `RIFFLE_DB_RETRIES` | `4` | Attempts per statement |
| `RIFFLE_HISTORY_DAYS` | `365` | Days of older PRs read as history |
| `RIFFLE_MIN_TRAIN_PRS` | `2000` | Below this a run fails instead of registering |
| `RIFFLE_TENANT_ROUNDS` | `200` | Extra boosting rounds a repo run adds |
| `RIFFLE_TENANT_LEARNING_RATE` | `0.02` | Learning rate for those rounds |
| `RIFFLE_TENANT_MIN_VALIDATION` | `150` | Below this a repo keeps the champion's calibration |
| `MLFLOW_TRACKING_URI` | — | The registry. Required. |
| `MLFLOW_EXPERIMENT` | `riffle-outcome` | Where runs are logged |
| `RIFFLE_MODEL_TEMPLATE` | `riffle-outcome-{owner}-{repo}` | Per-repo model name, as the scorer resolves it |
| `RIFFLE_GLOBAL_MODEL` | `riffle-outcome-setup-g` | The global model's name |
| `RIFFLE_WORK_DIR` | `/var/lib/riffle/trainer` | Where bundles are written before upload |
| `RIFFLE_THREADS` | every core | Threads for LightGBM and XGBoost |
| `RIFFLE_RETRAIN_ROWS` | `20000` | The latest PRs an automatic retrain trains on |
| `RIFFLE_ALLOW_GLOBAL` | — | `1` allows `"scope": "global"` (experiments only; the weekly CronJob trains the global model) |

## Container

```bash
docker build -f infra/docker/outcome-trainer/Dockerfile -t riffle-trainer .
docker run --rm -p 8081:8081 -v riffle-trainer-work:/var/lib/riffle/trainer \
  -e RIFFLE_DB_DSN=postgresql://riffle:***@postgres:5432/riffle \
  -e MLFLOW_TRACKING_URI=http://mlflow:5000 riffle-trainer
```

## Tests

```bash
python -m pytest services/trainer/tests -q
```

The fetching, the retries, the job flow and the naming run against fakes for Postgres and MLflow. The fitting
itself needs LightGBM and XGBoost and real rows: run a small job against a copy of the database, and compare the
run's `val_skill` with what the notebook reports for the same data.
