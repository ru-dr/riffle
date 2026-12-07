# Outcome model (setup G)

Predicts, when a pull request opens, whether it will land clean, land after rework or go nowhere, plus the reason
and post-merge label probabilities in `sample_output.csv`'s 56 columns. Start with `WRITEUP.md`.

Every path below is relative to this folder.

| Path | What it is |
|---|---|
| `WRITEUP.md` | The writeup: rows, leaks, how we measured, the five passes, the model, results, limitations |
| `pipeline.ipynb` | The whole pipeline, standalone, executed (outputs included): data, features, leakage tests, training, both evaluations, saving, scoring |
| `eval/by_pr/`, `eval/by_repo/` | `eval_script.py` reports and charts for the two splits (`report.txt` first) |
| `bias_report.py` | Slices the held-out predictions (newcomers, forks, agent branches, size, miner version, repo), flags disparities, writes `eval/*/bias/slices.csv` and `slices.png`; run it after the notebook |
| `model_gates.py`, `register_model.py` | The gates a run must pass; registering a passing run in MLflow and moving `@champion` only if it is not worse (the weekly CronJob runs it) |
| `promote.py` | The daily promoter (ADR 0030): decides `@champion` for every `riffle-outcome-*` model, including the trainer's versions; keeps `@previous`, rolls back (by hand, or automatically on live numbers, ADR 0037), deletes versions older than 90 days beyond the newest 5 |
| `health.py` | The daily model health check (ADR 0037): per tenant and repo, PSI of the predicted outcomes and the top inputs, live skill and calibration error on known outcomes, a status, and the retrain due; writes `model_health` and the live numbers on the serving MLflow version. Also the global model's drift, pooled over every active tenant (aggregates only), into `global_model_health`, with a global retrain due on drift that the hourly dispatcher starts (ADR 0047). Settings and arithmetic in `../lifecycle.py` |
| `tools/sample_output.csv` | The team's sample output; the notebook checks its column order against it |
| `DECISIONS.md` | Every decision in order, with the evidence and what it caused |
| `FEATURES_LOG.md` | Every feature built and tested, pass by pass, with full result tables |
| `experiments/` | The code, results and logs behind passes 1 to 5 (see its README) |
| `models/`, `predictions/` | Written by the notebook; not in git (the trained models are 89 MB) |

The features are also a module, `../outcome_features.py` (ADR 0022), for other models to use. The notebook keeps
its own copy on purpose so that it runs without any project code; both produce the same columns.

## Run it

```bash
cd pipelines/training/outcome
cp /path/to/riffle_mined_v0.1.zip .        # or set RIFFLE_DATA=/path/to/riffle_mined_v0.1.zip
jupyter nbconvert --to notebook --execute --inplace pipeline.ipynb
```

About 30 minutes on 16 cores, no GPU; `RIFFLE_FAST=1` runs a check on 5 repos in about 5 minutes. It uses
`pipelines/evaluation/eval_script.py` (or `tools/eval_script.py` when present). It writes `models/seen_repos/`,
`models/new_repos/`, `eval/` and `predictions/`.

## Score new PRs

After running the notebook, `score(table, "models/new_repos")` (or `models/seen_repos`) takes a raw miner table and
returns the 56 columns in order, then four extras. History features need every earlier PR of each repo in the table.

## Tests

`python -m pytest pipelines/training/outcome/experiments` (from the repo root): the cut test and the stale-open test
for the features. The notebook runs the same checks every time it runs. CI runs these in the `pipelines` job.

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
