# 0039: Model lifecycle settings and model status on the dashboard

- **Date:** 2026-12-03
- **Status:** Accepted
- **Owners:** #8 GitHub App (dashboard), with #2 Training

## Context

ADR 0037 put each tenant's model lifecycle in `org_rules` `model.lifecycle` (stored in `tenant_settings.rules`) and drift monitoring in `org_config` `monitoring.drift` (stored in `tenant_settings.config`). Nothing could edit them except SQL, so every tenant ran on the contract defaults. The daily health check writes one `model_health` row per tenant, day, repo and serving version, but nobody could see those rows without database access. Repo models exist only on plans with `plan_entitlements.repo_model` (Pro), and the global model is retrained by the platform for every tenant. Maintainers need to see which model ranks each repository and how it is doing, and to set how eagerly their repo models are retrained, promoted and rolled back.

## Decision

- **A Model section on the Settings page** (`services/app/components/settings/model-section.tsx`). Every user who can see the installation sees it, and it is saved with the rest of the page by the same Server Action. The same checks apply: the session, the installation, and GitHub confirming the user administers the account (ADR 0036).
- **Status, read-only** (`services/app/lib/model-status.ts`, one read-only transaction under row-level security):
  - Global model: its name, the version serving the newest global score of this installation (from `score_results.model_version`), shown as `@champion`, the date it first served one of the installation's repositories, and the latest `model_health` status of each repository it serves, counted by status. One fixed line: "Retrained weekly by Riffle; the global model is shared." No tenant can start or change a global run.
  - Per repository: the model in use (its own or the global one, with the version), the last day the health check marked its own model due for a retrain and why, live skill against validation skill with the number of known outcomes, live calibration error, drift status (`ok | warn | drift | insufficient_data`), and when the next automatic retrain can happen under the saved settings.
  - A value that was not measured is shown as "—" or "not enough data", never as 0.
  - The dashboard does not read MLflow. A version's training date is not in Postgres, so the page shows when the version first served instead.
- **Editable:**
  - `org_rules` `model.lifecycle` (Pro only): `retrain.enabled`, `retrain.schedule`, `retrain.min_new_outcomes`, `retrain.on_drift`, `calibration.method`, `promotion.max_skill_drop`, `promotion.calibration_limit` (a switch turns the check off, stored as `null`), and `auto_rollback.enabled`, `max_skill_drop`, `min_outcomes` and `window_days`.
  - `org_config` `monitoring.drift` (every plan): `enabled`, `threshold`, `window_days`.
- **Stored by merging:**
  - The lifecycle block is merged into the stored `tenant_settings.rules` document with `schema_version` `5.5`. Every key the page does not edit (other `org_rules` keys, `model.per_repo_layer`, keys added later) is kept.
  - The drift keys are merged into `config` the same way, so `metric`, `reference_days`, `min_prs` and `notify` stay as stored.
  - When the lifecycle block is not posted, the stored `rules` document is written back unchanged.
- **Plans:**
  - On Free, the lifecycle controls are shown disabled and marked "Pro", and the form does not post them.
  - The Server Action also drops a posted lifecycle block when `plan_entitlements.repo_model` is false.
  - The trainer already refuses repo runs for such tenants (ADR 0037).
- **Checked on the server against the contracts:**
  - `parseModelForm` (`services/app/lib/model-settings.ts`) enforces the schemas' enums and bounds.
  - `services/app/tests/model-settings.test.ts` fails if the defaults, enums or bounds drift from `contracts/org_rules.schema.json` or `contracts/org_config.schema.json`, and validates the written documents against them.
- No contract changes: every key edited already exists (`org_rules` 5.5, `org_config` 5.2).

## Options not taken

| Option | Why not |
| --- | --- |
| A separate form and save button for the Model section | Two save paths over one `tenant_settings` row; the page already has one save bar and one set of admin checks |
| Read the training date and live numbers from MLflow | The dashboard has no MLflow access, and adding it would put a second store on the page's read path; `model_health` and `score_results` hold what the page needs under row-level security |
| A "Retrain now" button that writes a `model_health` row | `retrain_reason` only allows `schedule` or `drift`, the health job replaces the day's row at 05:00, and the retrain job reads only today's rows at 07:00; a request would be overwritten or missed. It needs its own table or column that `retrain.py` reads |
| Let Free tenants save lifecycle settings | They have no repo models, so the values would change nothing and would mislead |

## Consequences

- New: `services/app/lib/model-settings.ts`, `services/app/lib/model-status.ts`, `services/app/components/settings/model-section.tsx` and their tests (including a Postgres test on the real migrations).
- Changed: `writeSettings` writes `tenant_settings.rules` (merged) as well as `config`. `tenantPlan` returns `repo_model`. The settings form gains the Model, Retraining, Promotion and rollback, and Drift monitoring sections.
- A saved lifecycle setting changes which repo model version serves after the next health check, promotion or retrain. Because it is in `org_rules`, it is part of what `model_version` pins (ADR 0037). Drift settings only change what the health check reports and, through `retrain.on_drift`, when a retrain starts.
- Invariants: scoring stays idempotent per `delivery_id`, with one pinned `model_version` per request. The page changes no score directly, involves no LLM, and sends nothing outside the installation.

## Revisit if

- Tenants ask for lifecycle settings per repository rather than per installation.
- The page needs the training date or the pooled global numbers that only MLflow holds.

## Open

- "Retrain now": a request table (or a column in `tenant_settings`) that `riffle_trainer.retrain` reads besides `model_health`, and how it counts against the training queue's quota.
