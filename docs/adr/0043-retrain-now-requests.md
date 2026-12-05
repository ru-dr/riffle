# 0043: "Retrain now" requests from the dashboard

- **Date:** 2026-12-04
- **Status:** Accepted
- **Owners:** #8 GitHub App (dashboard), with #2 Training

## Context

ADR 0039 left "Retrain now" open. Repo models are retrained only when the daily health check marks them due in `model_health` (ADR 0037), and `riffle_trainer.retrain` reads only today's rows. A `model_health` row cannot carry a request: `retrain_reason` allows only `schedule` or `drift`, the health check rewrites the day's row at 05:00, and the retrain job runs once, at 07:00. Admins want to retrain a repo's own model after a large change (for example once its history backfill, ADR 0040, has added rows) without waiting for the schedule. The trainer image needs 8 CPU and 32 GiB, runs on Spot under the Kueue queue `training`, and the dashboard's database login and the trainer's both have `riffle_app`.

## Decision

- **A request table, `retrain_requests`** (migration `infra/db/migrations/20261212000001_retrain_requests.sql`): `id`, `tenant_id`, `repo`, `requested_by`, `requested_at`, `status` (`pending | running | done | failed | refused`), `started_at`, `handled_at`, `registered_version`, `error`. Forced row-level security like every table. A partial unique index allows one open (`pending` or `running`) request per tenant and repo.
- **Grants:** `riffle_app` may select and insert, never update or delete. A new role, `riffle_retrain_worker`, may update `status`, `started_at`, `handled_at`, `registered_version` and `error`; it is granted to the trainer login only (`infra/k8s/platform/db-migrate/grants.sql`), because the dashboard's login is `riffle_app` too.
- **The button:** a "Retrain" button per repository in the Settings page's Model section (`services/app/components/settings/model-section.tsx`), calling the Server Action `retrainNow` (`services/app/app/i/[installation]/settings/retrain-action.ts`). It applies the checks of the Model section's lifecycle controls: the session, the installation, GitHub confirming the user administers the account (ADR 0036), and `plan_entitlements.repo_model` (Pro). The cell shows the newest request's state (requested, training, trained with the version, failed or refused with a short error).
- **Limits** (`services/app/lib/retrain.ts`): one open request per repository; at most 5 requests per installation in 24 hours (`RETRAIN_DAILY_LIMIT`), counted with the tenant row locked; only a repository in `repos` or already in `model_health`.
- **The consumer is `riffle_trainer.retrain`** (`services/trainer/riffle_trainer/retrain.py`):
  - It takes requests before the due repos. Tenants take turns, one request each per round. Each request is claimed (`pending` to `running`) in one statement with `FOR UPDATE SKIP LOCKED`, so two runs never train the same request.
  - It trains the repository as an ordinary repo run with the tenant's calibration method and reason `manual`, then sets `done` with `registered_version`, `failed` with the error, or `refused` when the trainer refuses (a plan without repo models).
  - A repository both requested and due that day trains once.
  - A request still `running` after 5 hours (longer than the Job's 4-hour deadline) lost its pod and is claimed again.
- **Latency:** a new CronJob, `retrain-requests` (`infra/k8s/platform/training/retrain-requests.yaml`), every 15 minutes, runs `python -m riffle_trainer.retrain --apply --requested-only` with the image, account, Kueue queue and resources of `retrain-models`, and `concurrencyPolicy: Forbid`. It trains nothing the health check marked due. With nothing pending it ends in seconds. `retrain-models` stays daily at 07:00 and also takes any request still pending.
- **Promotion is unchanged:** a manual retrain registers a version without an alias, like every retrain; `promote-models` decides the next morning whether it serves. A request never moves `@champion`.
- **`model_health` is unchanged:** its `retrain_reason` stays the health check's decision (`schedule | drift`). `manual` lives in the request and in the job's output. The Model section shows a finished request (done or failed) as the repository's last retrain with reason `manual` when it is newer than the health check's.
- No contract changes: no schema in `contracts/` has a retrain reason.

## Options not taken

| Option | Why not |
| --- | --- |
| Write a `model_health` row with a new reason | The health check replaces the day's row at 05:00, the retrain job reads only today's rows, and the row's meaning (what the check measured) would mix with a user's request |
| A column in `tenant_settings` | One value per tenant: no history, no per-repo state, and the settings row is written by the whole Settings form |
| Run `--requested-only` from the daily 07:00 Job only | A request could wait up to a day |
| Call the trainer Deployment's `POST /train` from the dashboard | It runs at 0 replicas by design, and the dashboard would need network access to the training namespace |
| A small dispatcher pod that starts the large Job only when a request is pending | Needs Kubernetes API access (RBAC to create Jobs) and the database from the same pod; the 15-minute check on the trainer's own Job is simpler, and with nothing pending its pod lives seconds |
| KEDA on the request table | KEDA cannot log in to Cloud SQL with the trainer's Google account (ADR 0037) |
| Let the dashboard's login update requests | A dashboard bug or a forged Server Action call could mark a request done; only the trainer moves requests along |

## Consequences

- New: the table `retrain_requests`, the role `riffle_retrain_worker` (granted to `riffle-staging-trainer`), the CronJob `retrain-requests`, `services/app/lib/retrain.ts`, the Server Action `retrainNow`, `Database._write` in the trainer, and their tests (`services/app/tests/backfill-retrain.test.ts`, `postgres.test.ts`, `services/trainer/tests/test_lifecycle.py`).
- Changed: `retrain.py` takes requests first and has `--requested-only`; the Model section gains a "Retrain now" column; `RepoModelStatus.last_retrain.reason` may be `manual`.
- `retrain-requests` is suspended until `infra/k8s/platform/training/kustomization.yaml` tags an `outcome-trainer` image with this code; the current tag would exit with a usage error.
- Every 15 minutes a trainer pod (8 CPU, 32 GiB on Spot) is scheduled through Kueue even when nothing is pending, and ends in seconds. A long manual run holds the `training` queue's quota like any retrain, so it can delay `global-training` or the daily retrains.
- A manual retrain resets the repository's schedule: the health check counts the schedule from the newest version of the repo model.
- Invariants: scoring stays idempotent per `delivery_id` and one `model_version` is pinned per request, because a manual version serves only after promotion. No LLM is involved, nothing leaves the installation, and the request is confined to its tenant by row-level security.

## Revisit if

- The 15-minute pods cost or delay more than a dispatcher would.
- Admins hit the daily limit of 5 often, or ask for a limit per repository.
- Tenants ask for a manual retrain to be promoted at once rather than the next morning.

## Open

- Whether a manual run should train on more rows than `RIFFLE_RETRAIN_ROWS` (20000).
- Whether the global model needs an equivalent for the platform team.
