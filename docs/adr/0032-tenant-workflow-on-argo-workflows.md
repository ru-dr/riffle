# 0032: Tenant workflow on Argo Workflows, and the values ADR 0025 left open

- **Date:** 2026-11-29
- **Status:** Accepted
- **Owners:** #10 Deployment & CI/CD, with #8 GitHub App

## Context

ADR 0025 says a durable workflow engine runs the install and uninstall steps for each tenant, but leaves the engine open, along with the grace period before deletion, how long services cache a decrypted data key, and how long Postgres backups are kept. The scorer and the score log writer need a `tenants` row per installation, and until the workflow exists those rows are added by hand. The cluster is already run by Argo CD from `infra/k8s`, and background work already uses Kubernetes Jobs with Kueue (`infra/k8s/platform/training-queues`). The score log writer already caches data keys for 600 seconds (`KEY_CACHE_SECONDS`), and the Cloud SQL module keeps 7 daily backups (`backups_retained`).

## Decision

- **Engine: Argo Workflows**, installed by Argo CD as a platform app in `infra/k8s/platform/argo-workflows`, with its own namespace. It uses the Postgres instance already in the cluster for workflow archive and keeps no other state.
- **Two workflow templates**, `tenant-install` and `tenant-uninstall`, in the same directory. Each step is a container that runs one idempotent command keyed on the installation ID, with retries and backoff.
- **`services/app` starts them.** On `installation.created` it submits `tenant-install`; on `installation.deleted`, `tenant-uninstall`. The workflow name is derived from the installation ID and event, so a repeated event does not start a second run.
- **Grace period: 30 days** from `installation.deleted` before rows, objects and the data key are destroyed. A reinstall inside that window cancels the deletion.
- **Data key cache: 600 seconds** in every service that decrypts tenant objects, the value the score log writer already uses.
- **Postgres backups: 7 daily backups**, the current `backups_retained` default. A deleted tenant's rows are gone from all backups 7 days after the deletion step runs.
- **Owners confirmed:** #10 Deployment & CI/CD for the engine and templates, #8 GitHub App for starting them.

## Options not taken

| Option | Why not |
| --- | --- |
| Temporal | A separate server, database and SDK to run and upgrade; the steps are few and short, so a Kubernetes-native engine is enough |
| Plain Kubernetes Jobs started by the app | No resume after a failed step, which ADR 0025 requires |
| Steps inside `services/app` | Ties a long uninstall (30 days) to a web service's lifetime and restarts |

## Consequences

- New platform app and Argo CD application under `infra/k8s/platform/argo-workflows` and `infra/k8s/apps/staging`.
- `services/app` needs a service account allowed to submit workflows in that namespace only.
- The step commands (create tenant row, create data key, start backfill, delete rows and prefix, destroy key) live with the services that own the data; the templates only call them.
- `docs/infra-handover.md` no longer lists the engine as pending.

## Revisit if

- Workflows need to run outside one cluster, or for more than one environment from one place.
- The number of tenant events makes the engine's own database or controller a bottleneck.
