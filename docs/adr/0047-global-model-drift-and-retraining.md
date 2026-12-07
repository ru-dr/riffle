# 0047: Pooled drift for the global model, and retraining it when it drifts

- **Date:** 2026-12-06
- **Status:** Accepted
- **Owners:** #2 Training

## Context

ADR 0037 measures drift per tenant and repository, against that repository's own recent past, and retrains a repository's own model when it drifts. The global model (`riffle-outcome-setup-g`) serves every repository without its own model and every repository on the free plan, but nothing watches its inputs or outputs as a whole, and it is trained only by the weekly CronJob `global-training`. ADR 0037 rejected drift against the training data because the global model is trained on other repositories, so every tenant would read as drifted. Each tenant's rows can be read only under row-level security with `app.tenant_id` set, and one tenant must never change the model every free tenant is served (ADR 0037). The hourly dispatcher (ADR 0045) already creates Jobs from a template CronJob only when there is work.

## Decision

- **Global drift in the daily health check** (`pipelines/training/outcome/health.py`, CronJob `model-health`, 05:00 UTC), after the per-repository rows:
  - Pooled over every active tenant. Each tenant's rows are read under its own row-level security, as for repositories; only aggregates (counts per quantile group) leave each tenant's read. No row of one tenant is stored with another's.
  - PSI as for repositories (ADR 0037): 10 quantile groups of the reference, missing values a group of their own, the first score of each PR. On the three predicted outcome probabilities, and on the global model's most important inputs.
  - Windows: the last 7 days against the 90 days before them. Fewer than 200 PRs on either side: `insufficient_data`.
  - Platform settings, environment variables, not tenant settings: `RIFFLE_GLOBAL_DRIFT_THRESHOLD` `0.2`, `RIFFLE_GLOBAL_DRIFT_WINDOW_DAYS` `7`, `RIFFLE_GLOBAL_DRIFT_REFERENCE_DAYS` `90`, `RIFFLE_GLOBAL_DRIFT_MIN_PRS` `200`, `RIFFLE_GLOBAL_RETRAIN_ON_DRIFT` `1`, `RIFFLE_GLOBAL_RETRAIN_MIN_DAYS` `7`.
  - Status `ok`, `warn`, `drift` or `insufficient_data`. With `drift` and `RIFFLE_GLOBAL_RETRAIN_ON_DRIFT=1`, a retrain is due, at most once every `RIFFLE_GLOBAL_RETRAIN_MIN_DAYS` days, counted from the newest earlier row that was due (cooldown). The global model's 20 most important inputs are measured, as for repos.
  - The check fails open: an error in the global part is logged and the per-repository rows and the scoring path are unaffected.
- **New table `global_model_health`** (`infra/db/migrations/20261215000001_global_model_health.sql`): one row a day, with `day`, `model_version`, `status`, `outcome_psi`, `input_psi` (jsonb), `prs_window`, `prs_reference`, `tenants`, `retrain_due`, `retrain_reason`, `reasons` (jsonb, the plain-words reasons), `settings` (jsonb, the threshold, windows and minimum it was measured with), `checked_at`, `dispatched_at` and `dispatched_job`. The health job's re-run of a day never touches the two dispatch columns. It is a platform table: no row-level security, aggregates only, granted to `riffle_lifecycle`.
- **Dispatch** (`services/trainer/riffle_trainer/dispatch.py`, CronJob `retrain-dispatch`, hourly, ADR 0045): when the newest `global_model_health` row has `retrain_due` and no `dispatched_at`, and no Job owned by `global-training` is unfinished, it creates one Job from `cronjob/global-training`, as it does for `retrain-requests`, and sets `dispatched_at` and `dispatched_job`; it claims the row before creating the Job, so a row starts at most one, and clears the claim if the Job could not be created. A second cooldown, `RIFFLE_GLOBAL_RETRAIN_COOLDOWN_HOURS` `168`, holds a dispatch within a week of the last one, so drift that lasts while a new version waits for promotion does not start a run every day. The Job's pod carries the annotation `riffle.dev/trigger: drift`, and the registered version's note says `drift` instead of `weekly`. Gated by `RIFFLE_GLOBAL_RETRAIN_DISPATCH`, on in staging only. Its Role gains `get` on `cronjobs/global-training` (by name).
- **Redeployment is unchanged:** the Job registers its version without an alias (`register_model.py`), `promote-models` (06:00) decides `@champion` (ADR 0030), and the scorer's refresh loop loads the new champion with no restart.
- **Global automatic rollback stays off** (`RIFFLE_GLOBAL_AUTO_ROLLBACK` unset, ADR 0037).
- This supersedes only the global-model part of ADR 0037 ("The global model is still trained by `global-training`" and the absence of any global drift measure). The per-repository drift, settings, rollback and retraining of ADR 0037 stand, and so does its rejection of drift against the training data.

### Why this is not drift against the training data

ADR 0037 rejected comparing live PRs with the global model's training data, because that data is other repositories and every tenant would read as drifted. Pooled drift compares live PRs with live PRs: the last 7 days of every tenant's scored PRs against the 90 days before them, from the same tenants. The reference is the served population's own recent past, as for a repository, only pooled. It flags a change in what the global model is being asked to score, not the fixed difference between tenants and the training repositories.

## Options not taken

| Option | Why not |
| --- | --- |
| Drift against the training data | Rejected in ADR 0037 for the reason above; still holds |
| Infer global drift from the per-repository rows (for example, the share of repositories in `drift`) | Small repositories are mostly `insufficient_data`; pooling the PRs measures the served population directly |
| Retrain the global model from one tenant's drift or settings | One tenant would change the model every free tenant is served (ADR 0037) |
| Put the global settings in `org_config` or `org_rules` | They are the platform's, not any tenant's; tenant settings never decide the global model |
| Let `health.py` start the training Job | It runs as the `retrain` account, which has no Kubernetes API token or Role; the dispatcher already creates Jobs from template CronJobs (ADR 0045) |
| Store pooled raw values or per-tenant rows in the platform table | Only aggregates are needed for PSI; the platform table holds no tenant's rows |

## Consequences

- New: the table `global_model_health` and its migration; the global part of `health.py`; the global branch of `riffle_trainer.dispatch`; their tests.
- Changed: the `retrain-dispatch` Role (`get` on `cronjobs/global-training`); the CronJob `global-training` can now run outside its Sunday schedule, through the same Kueue queue `training` and its quota.
- The platform table records, per day, how many tenants were pooled. With one active tenant the pooled numbers are that tenant's aggregates; they stay in the installation's database, readable by the platform roles only.
- Invariants: the LLM is not involved; nothing leaves the installation; scoring is unchanged, and the new version is pinned and swapped whole as before. A failed health check or dispatch only means no global retrain that day. Training still runs under the queue's backpressure.

## Revisit if

- Pooled PSI flags `drift` while the global model's pooled live skill holds, more than occasionally.
- One large tenant dominates the pooled PRs so that the global status follows that tenant alone.
- Global retrains triggered by drift do not produce versions that `promote-models` accepts.

## Open

- Whether `RIFFLE_GLOBAL_AUTO_ROLLBACK` should be on in staging, and at what `min_outcomes` for the pooled global numbers (carried over from ADR 0037).
- `global-training` is still `suspend: true` and reads `releases/dataset_merged.parquet` from the snapshots bucket, which was empty when last checked (2026-12-03). Until a data release is there, a dispatched global Job fails at `fetch-data`.
- A drift-triggered run trains on the same data release as the weekly run. How the release is refreshed, so that a retrain after drift sees newer data, is not decided.
