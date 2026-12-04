# 0037: Drift, live calibration, automatic rollback and scheduled retraining, set per tenant

- **Date:** 2026-12-03
- **Status:** Accepted
- **Owners:** #2 Training, with #9 Inference

## Context

ADR 0030 made `promote.py` the only writer of `@champion` and `@previous`, with rollback by hand, and left automatic rollback open until live outcomes existed. The outcome labeller (ADR 0033) now writes each tenant's outcomes into `mined_prs`, and every score is in `score_results` with the exact `model_version` that made it, so the scores of a serving version can be joined with what happened. Nothing measured drift, nothing compared a serving version's live accuracy with its validation numbers, and repo models were trained only when someone called the trainer. Tenants need to set how eagerly this happens, and the dashboard's settings page will edit it, so the settings belong in the contracts.

## Decision

- **Settings, in the contracts:**
  - `org_rules` `model.lifecycle` (`contracts/org_rules.schema.json` 5.5), because it decides which model serves and so is hashed into `model_version`:
    - `retrain`: `enabled` `true`, `schedule` `weekly` (`daily | weekly | monthly`), `min_new_outcomes` `200`, `on_drift` `true`.
    - `promotion`: `max_skill_drop` `0.005`, `calibration_limit` `0.03` (null does not check).
    - `auto_rollback`: `enabled` `true`, `window_days` `14`, `min_outcomes` `200`, `max_skill_drop` `0.05`.
    - `calibration`: `method` `none` (`none | isotonic | platt`).
  - `org_config` `monitoring.drift` (`contracts/org_config.schema.json` 5.2, org only), because it only watches: `enabled` `true`, `metric` `psi`, `threshold` `0.2`, `window_days` `7`, `reference_days` `90`, `min_prs` `50`, `notify` `dashboard`.
  - Stored per tenant in `tenant_settings` (ADR 0036): `monitoring` in the `config` document the dashboard's Settings page already writes, `model.lifecycle` in a new nullable column `rules`, the tenant's `org_rules` document (migration `infra/db/migrations/20261208000001_model_lifecycle.sql`). `pipelines/training/lifecycle.py` lays them over the contract defaults, and a test keeps its defaults equal to the schemas'.
- **Daily health check** `pipelines/training/outcome/health.py`, CronJob `model-health` at 05:00 UTC (`infra/k8s/platform/training/model-health.yaml`, training image, `retrain` account). For every active tenant and each repo scored lately, one row in the new table `model_health` (`infra/db/migrations/20261207000001_model_lifecycle.sql`) per tenant, day, repo and serving version:
  - Drift: PSI (10 quantile groups of the reference, missing values a group of their own) of the three predicted outcome probabilities, first score of each PR, the last `window_days` against the `reference_days` before them; and of the model's 20 most important inputs (`eval/by_repo/shap/shap_importance.csv`), built with `outcome_features.build_features` from the tenant's own `mined_prs` rows. Fewer than `min_prs` PRs on either side: null.
  - Live: skill (1 - Brier / Brier of the base rate, as the trainer's `val_skill`), Brier and calibration error (classwise, 15 equal-size groups, as the evaluation script's) on the first scores of the serving version in the last `auto_rollback.window_days` whose outcome is known.
  - Status: `drift` when the outcome PSI reaches the threshold; `warn` at half of it, when an input reaches it, or when live calibration error is above `calibration_limit` on at least `min_outcomes` outcomes; `insufficient_data` when nothing could be measured; else `ok`.
  - Retrain: `drift` (status drift and `on_drift`) or `schedule` (the schedule has passed since the repo model's newest version and at least `min_new_outcomes` outcomes closed since), at most once a day, for tenants whose plan has repo models.
  - It writes the live numbers on the serving MLflow version (`live_skill`, `live_outcomes`, `live_calibration_error`, `live_checked_at`) and the tenant's `promotion` and `auto_rollback` rules on each of its repo models (registered-model tag `riffle_lifecycle`). The global model's live numbers are pooled over every tenant.
- **Automatic rollback in `promote.py`** (still the only writer of the aliases): when the champion's live skill is below its validation skill by more than `auto_rollback.max_skill_drop`, on at least `min_outcomes` outcomes, measured in the last 48 hours (`RIFFLE_LIVE_MAX_AGE_HOURS`), `@champion` goes back to `@previous`, the old champion is tagged `rolled back` with the reason, and the restored version's old live numbers are cleared. No `@previous`: hold and report. A run that rolls back decides the candidate the next day. A repo model follows its tenant's rule; the global model follows the platform's, off unless `RIFFLE_GLOBAL_AUTO_ROLLBACK=1`, never one tenant's. A repo model's candidate is also held to its tenant's `promotion` rule.
- **Retraining:** CronJob `retrain-models` at 07:00 UTC (`infra/k8s/platform/training/retrain-models.yaml`, trainer image and account, Kueue queue `training` on Spot) runs `python -m riffle_trainer.retrain --apply`: today's due repos, one ordinary repo run each, with the tenant's calibration method. Versions are registered without an alias, and promotion decides the next morning. The global model is still trained by `global-training`.
- **Calibration:** with `isotonic` or `platt`, the trainer fits one map per outcome on the held-out rows after the model's own vector scaling, saves it in the bundle's `meta.json` as `post_calibration`, and reports two-fold cross-fitted numbers (`val_calibration_error` and `val_skill_before_calibration` too). The scorer applies it after the notebook's `predict_bundle` (`scorer/predict.py`) and the model library in `riffle_scorer/bundle.py`; a bundle without it scores as before. It lives in the bundle, so the pinned `model_version` pins it.
- **Listing tenants:** a role `riffle_lifecycle` may read the active rows of `tenants` (a select policy for that role only) and nothing else; it is granted to the `retrain` and `trainer` logins (`infra/k8s/platform/db-migrate/grants.sql`). Every tenant's own rows are still read with `app.tenant_id` set.

## Options not taken

| Option | Why not |
| --- | --- |
| Drift against the training data | The global model's training data is other repositories, so every tenant would read as drifted; a repo's own recent past is the reference that means something |
| Drift from the encrypted score log (ADR 0024, 0028) | The job would need every tenant's data key; `mined_prs` and `score_results` hold what it needs under row-level security |
| Let `health.py` move the aliases | Two writers of one alias could undo each other's decisions (ADR 0030) |
| Roll the global model back on one tenant's numbers or settings | One tenant would change the model every free tenant is served |
| Wait 90 days for every outcome to mature before judging live skill | A bad version would serve for three months; known outcomes in a 14-day window arrive in days, with `min_outcomes` as the guard |
| A queue table and KEDA to start the trainer | KEDA cannot log in to Cloud SQL with the trainer's Google account; a daily Job does the same with nothing new to run |
| Put the drift settings in `org_rules` | They never change what serves; only what follows from them (`retrain.on_drift`) does, and that is in `org_rules` |

## Consequences

- New: `pipelines/training/lifecycle.py`, `pipelines/training/outcome/health.py`, `services/trainer/riffle_trainer/retrain.py`, the table `model_health`, the column `tenant_settings.rules`, the role `riffle_lifecycle`, the CronJobs `model-health` and `retrain-models` (both suspended until images with this code are in Artifact Registry and their tags set), and their tests. The training image gains `psycopg` and `lifecycle.py`; the trainer image gains `lifecycle.py`.
- Changed: `promote.py` (automatic rollback, the tenant's promotion rule, `calibration_limit`); the trainer (`calibration` on a job, `val_calibration_error` logged and tagged); the bundle format gains an optional `post_calibration`.
- Contracts: `org_rules` 5.5, `org_config` 5.2, both minor (optional keys with defaults).
- The Settings page (ADR 0036) saves `config` with only the keys it edits, so a `monitoring` block written there by other means is replaced on its next save; until the page edits `monitoring` and `model.lifecycle`, the defaults apply.
- The `retrain` login can now read the active tenants' rows of `tenants` (ids, account login, plan); no tenant's data.
- Invariants: one pinned `model_version` per request is unchanged (a rollback swaps whole versions, a calibration is inside its version); scoring stays idempotent per `delivery_id`; no LLM is involved; nothing leaves the installation. Live skill is measured on outcomes known so far, which over-represents PRs that close quickly; the default `max_skill_drop` of 0.05 is ten times the promotion tolerance for that reason.
- Supersedes ADR 0030's open point "Automatic rollback when live accuracy drops"; the rest of ADR 0030 stands.

## Revisit if

- Live skill on the default settings rolls back a version that later proves no worse on mature outcomes.
- PSI on 7-day windows flags most repositories as `warn` or `drift` while their live skill holds.
- The dashboard needs per-repository settings, not only per tenant.

## Open

- Whether `RIFFLE_GLOBAL_AUTO_ROLLBACK` should be on in staging, and at what `min_outcomes` for the pooled global numbers.
- Whether `notify: dashboard` should also feed the `notifications.digest` once notifications are built.
- The validation skill compares outside contributors on mature PRs; live skill compares every scored PR with a known outcome. How far the two differ on real tenants is not yet measured.
