# Outcome model (setup G)

Predicts, when a pull request opens, whether it will land clean, land after rework or go nowhere, plus why a PR
goes nowhere and the post-merge label probabilities. A blend of LightGBM, XGBoost and logistic regression,
recalibrated, averaged over 3 seeds. Runs in the `infra/docker/outcome-training` image (`run.sh`).

| File | What it does |
|---|---|
| `pipeline.ipynb` | The whole training pipeline: data, features, point-in-time tests, training, both evaluations, saving, scoring. Writes `models/`, `eval/`, `predictions/` |
| `bias_report.py`, `bias_mitigation.py` | Results by slice of PRs, and the cost of threshold mitigation; write `eval/*/bias/` |
| `shap_report.py` | SHAP attributions; writes `eval/*/shap/` (`health.py` reads `eval/by_repo/shap/shap_importance.csv`) |
| `model_gates.py` | Validation, bias and regression gates on `eval/`; exits 1 on a failure |
| `register_model.py` | Registers a run that passes the gates as a new MLflow version. Never moves an alias |
| `promote.py` | Decides `@champion` / `@previous` for every `riffle-outcome-*` model, rolls back, prunes old versions (daily CronJob) |
| `health.py` | Daily model health per tenant and repo: drift, live skill and calibration, retrain and rollback due (daily CronJob) |

`eval/` in git holds only what the gates and `health.py` read (`summary.json` per split, `by_repo/bias/slices.csv`,
`by_repo/shap/shap_importance.csv`); CI's model-gates job compares a PR's files with main's.

## Run

```bash
cd pipelines/training/outcome
RIFFLE_DATA=/path/to/dataset.zip jupyter nbconvert --to notebook --execute --inplace pipeline.ipynb
python bias_report.py && python bias_mitigation.py && python shap_report.py
python model_gates.py
MLFLOW_TRACKING_URI=http://<mlflow>:5000 python register_model.py --data "$RIFFLE_DATA"
python promote.py --tracking-uri http://<mlflow>:5000 [--apply]
```

About 30 minutes on 16 cores, no GPU; `RIFFLE_FAST=1` is a quick check on a few repos.

## Environment

| Variable | Used by | Meaning |
|---|---|---|
| `RIFFLE_DATA` | notebook, reports | the miner dataset (zip or parquet); default `riffle_mined_v0.1.zip` in this folder |
| `RIFFLE_OUT`, `RIFFLE_EVAL_SCRIPT`, `RIFFLE_FAST` | notebook | output folder, evaluation script path, quick mode |
| `RIFFLE_VARIANT` | notebook, register | `gitonly`: no LLM, OSV or Semgrep inputs, registered as `riffle-outcome-setup-g-gitonly` (accounts without external enrichment, and PRs whose LLM call failed) |
| `RIFFLE_LLM_REFERENCE` | notebook | an `llm_model`: LLM answers of other models count as missing |
| `RIFFLE_INPUT_RULES` | notebook | `0`: inputs as mined. Default: `outcome_features.input_rules` (Semgrep nulled, a blank OSV answer on a PR without a dependency manifest is 0), recorded in `meta.json` `inputs` so the scorer reads rows the same way |
| `MLFLOW_TRACKING_URI` | register, promote, health | the MLflow server; register_model falls back to a local `mlruns/` |
| `RIFFLE_GLOBAL_MODEL` | promote, health | the global model name (default `riffle-outcome-setup-g`) |
| `RIFFLE_KEEP_VERSIONS`, `RIFFLE_MAX_VERSION_AGE_DAYS` | promote | pruning: keep the newest 5, delete others older than 90 days |
| `RIFFLE_LIVE_MAX_AGE_HOURS`, `RIFFLE_GLOBAL_AUTO_ROLLBACK` | promote | automatic rollback on live numbers |
| `RIFFLE_DB_DSN`, `RIFFLE_DRIFT_FEATURES` | health | Postgres connection; how many top inputs get a PSI (20) |
