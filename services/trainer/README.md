# trainer

Trains the at-open outcome model on the latest PRs in the `mined_prs` table and registers each result as a new
MLflow model version. A repo run continues the global `@champion` on one repo's PRs, reading as that tenant under
row-level security. It never promotes: versions are registered without an alias.

## Run locally

From the repo root (the trainer imports `pipelines/training` and `services/scorer`):

```bash
pip install -r services/trainer/requirements.txt
export RIFFLE_DB_DSN=postgresql://riffle:secret@localhost:5432/riffle
export MLFLOW_TRACKING_URI=http://localhost:5000
export PYTHONPATH=services/trainer:services/scorer:pipelines/training
uvicorn riffle_trainer.api:app --port 8081

curl -XPOST localhost:8081/train -H 'content-type: application/json' \
     -d '{"scope": "repo", "repo": "example-org/example-repo", "tenant_id": "12345", "rows": 20000}'

python -m riffle_trainer.retrain [--apply] [--requested-only]   # repos due today and "Retrain now" requests
python -m riffle_trainer.dispatch                               # in cluster: start a retrain Job if a request waits
```

Routes: `POST /train` (202 with a job id), `GET /jobs`, `GET /jobs/{id}`, `GET /health`, `GET /metrics`.

## Test

```bash
cd services/trainer && python -m pytest tests -q
```

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `RIFFLE_DB_DSN` | none (required) | Postgres connection string |
| `RIFFLE_DB_TABLE` | `mined_prs` | Table or view of mined PR rows |
| `RIFFLE_DB_BATCH` | `5000` | Rows per fetch |
| `RIFFLE_DB_RETRIES` | `4` | Attempts per read statement |
| `RIFFLE_HISTORY_DAYS` | `365` | Days of older PRs read as history context (never trained on) |
| `RIFFLE_MIN_TRAIN_PRS` | `2000` | Below this many trainable rows a run fails instead of registering |
| `RIFFLE_TENANT_ROUNDS` | `200` | Extra boosting rounds a repo run adds to the champion |
| `RIFFLE_TENANT_LEARNING_RATE` | `0.02` | Learning rate for those rounds |
| `RIFFLE_TENANT_MIN_VALIDATION` | `150` | Below this many held-out PRs a repo keeps the champion's calibration |
| `RIFFLE_TENANT_MIN_REASON_ROWS` | `300` | Below this many goes-nowhere PRs a repo keeps the champion's reason model |
| `RIFFLE_THREADS` | all cores | Threads for LightGBM and XGBoost |
| `RIFFLE_ALLOW_GLOBAL` | unset | `1` allows `"scope": "global"` runs (experiments only) |
| `RIFFLE_RETRAIN_ROWS` | `20000` | Latest PRs a `retrain` run trains on |
| `MLFLOW_TRACKING_URI` | none (required) | MLflow registry, e.g. `http://mlflow.riffle-ml.svc:5000` in cluster |
| `MLFLOW_EXPERIMENT` | `riffle-outcome` | Experiment runs are logged to |
| `RIFFLE_MODEL_TEMPLATE` | `riffle-outcome-{owner}-{repo}` | Per-repo model name, as the scorer resolves it |
| `RIFFLE_GLOBAL_MODEL` | `riffle-outcome-setup-g` | Global model name |
| `RIFFLE_WORK_DIR` | `/var/lib/riffle/trainer` | Where bundles are written before upload |
| `RIFFLE_DISPATCH_NAMESPACE` | the pod's namespace, else `riffle-ml` | Namespace of the retrain CronJob (`dispatch`) |
| `RIFFLE_DISPATCH_CRONJOB` | `retrain-requests` | Suspended CronJob used as the Job template (`dispatch`) |
| `KUBERNETES_SERVICE_HOST`, `KUBERNETES_SERVICE_PORT` | set by Kubernetes | API server address (`dispatch`) |
| `SENTRY_DSN` | unset | Optional error tracking (Sentry or self-hosted GlitchTip); off unless set. Sends only the error and its stack: no request bodies, local variables, breadcrumbs or PR content |
| `SENTRY_ENVIRONMENT` | unset | Environment reported with errors (the chart sets `staging` or `prod`) |
| `RIFFLE_RELEASE` | unset (`IMAGE_TAG` if set) | Release reported with errors; the chart sets it to the image tag |
