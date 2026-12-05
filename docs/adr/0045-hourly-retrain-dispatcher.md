# 0045: An hourly dispatcher starts "Retrain now" Jobs only when a request waits

- **Date:** 2026-12-04
- **Status:** Accepted
- **Owners:** #2 Training, with #8 GitHub App (dashboard)

## Context

ADR 0043 runs the dashboard's "Retrain now" requests from the CronJob `retrain-requests` every 15 minutes, on the trainer image with 8 CPU and 32 GiB on Spot through the Kueue queue `training`. Each run schedules that pod even when no request is pending, which is almost every run; ADR 0043 lists "the 15-minute pods cost or delay more than a dispatcher would" under Revisit if. The owner decided that requests are picked up hourly and that an idle system must use the least resources. Reading requests needs the database as the trainer's login (the roles `riffle_lifecycle` and `riffle_retrain_worker` are granted to `riffle-staging-trainer` only, `infra/k8s/platform/db-migrate/grants.sql`), and Terraform binds one Kubernetes account to each Google account (`infra/terraform/modules/service-accounts/main.tf`). This ADR changes ADR 0043's "Latency" bullet; the rest of ADR 0043 stands.

## Decision

- **`retrain-requests` is suspended for good and is only a template** (`infra/k8s/platform/training/retrain-requests.yaml`). Its jobTemplate is unchanged: `retrain.py --apply --requested-only`, the `trainer` account, the Kueue label `kueue.x-k8s.io/queue-name: training`, 8 CPU and 32 GiB.
- **A new CronJob, `retrain-dispatch`** (`infra/k8s/platform/training/retrain-dispatch.yaml`): `0 * * * *` UTC, `concurrencyPolicy: Forbid`, `startingDeadlineSeconds: 600`, `backoffLimit: 0`, `activeDeadlineSeconds: 300`. It runs `python -m riffle_trainer.dispatch` on the trainer image with 50m CPU and 192 MiB, on Spot through a node selector, with the Cloud SQL Proxy as a native sidecar like the other jobs. It has no Kueue label: it is not a training Job.
- **The dispatcher** (`services/trainer/riffle_trainer/dispatch.py`) lists the active tenants through `riffle_lifecycle` and counts, as each tenant (`app.tenant_id` set, under row-level security), the `retrain_requests` rows that could be claimed: `pending`, or `running` past the 5-hour stale lease `retrain.py` uses. The condition and the lease live in `riffle_trainer/claims.py`, shared by both.
  - None: it logs that and exits 0. It does not call the Kubernetes API.
  - Some: it reads the CronJob `retrain-requests`, lists the Jobs in `riffle-ml`, and if none owned by that CronJob is unfinished (waiting in Kueue or running) it creates one Job named `retrain-requests-<unix time>`, as `kubectl create job --from=cronjob/retrain-requests` does: the jobTemplate's labels, annotations and spec, the annotation `cronjob.kubernetes.io/instantiate: manual`, and an owner reference to the CronJob with `controller: true`. The Job keeps the queue label, so Kueue admits it as before.
  - An active Job means no second one: that Job claims every request, including ones made while it runs, before it ends.
  - Any database or API error is logged and the exit code is 1; the next hour tries again.
- **The Kubernetes API** is reached with the pod's service-account token and CA through the Python standard library (`urllib`, `ssl`); no new dependency. The client is injected in tests.
- **Identity:** the dispatcher runs as the existing `trainer` Kubernetes account, because it must log in to Postgres as `riffle-staging-trainer`. It is the only `trainer` pod with `automountServiceAccountToken: true`; `global-training` now sets it to `false` like the other training jobs and the trainer Deployment.
- **RBAC:** a Role `retrain-dispatch` in `riffle-ml` allows only `get` on `cronjobs/retrain-requests` and `list` and `create` on `jobs`, bound to `trainer` by the RoleBinding `trainer-dispatches-retrain-requests`.
- **`retrain-dispatch` starts suspended** until `infra/k8s/platform/training/kustomization.yaml` tags an `outcome-trainer` image that contains `riffle_trainer.dispatch`.

## Options not taken

| Option | Why not |
| --- | --- |
| Keep `retrain-requests` every 15 minutes (ADR 0043) | An 8 CPU / 32 GiB Spot pod is scheduled through Kueue every 15 minutes with nothing to do |
| Run `retrain-requests` itself hourly | Still a full trainer pod every hour when idle |
| A dispatcher account of its own | Needs a new Google account, Workload Identity binding and Cloud SQL user in Terraform and new database grants, for the same login the trainer already has |
| The `kubernetes` Python client in the trainer image | A new dependency for three API calls |
| KEDA on the request table | KEDA cannot log in to Cloud SQL with the trainer's Google account (ADR 0037, ADR 0043) |

## Consequences

- New: `services/trainer/riffle_trainer/dispatch.py`, `riffle_trainer/claims.py` (moved out of `retrain.py`), `services/trainer/tests/test_dispatch.py`, `infra/k8s/platform/training/retrain-dispatch.yaml` (CronJob, Role, RoleBinding).
- Changed: `retrain-requests` is a template only; `global-training` mounts no API token.
- A request now waits up to an hour, plus Kueue admission, instead of up to 15 minutes. An idle hour costs one pod of 50m CPU and 192 MiB (plus the 20m / 32 MiB proxy) for a few seconds.
- The `trainer` Kubernetes account can create Jobs in `riffle-ml`; only the dispatcher's pod has a token to use it.
- At 07:00 `retrain-dispatch` and `retrain-models` start together; both may claim requests. Claims use `SKIP LOCKED`, so no request is trained twice, but a dispatched Job may find nothing left and end at once.
- Invariants: unchanged. The dispatcher reads only whether requests exist, per tenant under row-level security; it trains nothing and moves no request along. No LLM is involved and nothing leaves the installation.

## Revisit if

- Admins ask for requests to start sooner than within the hour.
- Dispatched Jobs often find nothing to claim (for example because `retrain-models` took the requests first).
- The dispatcher needs more Kubernetes API calls than the three it makes.
