# 0041: How Argo Workflows is installed, and the first tenant template

- **Date:** 2026-12-04
- **Status:** Accepted
- **Owners:** #10 Deployment & CI/CD, with #8 GitHub App

## Context

ADR 0032 chose Argo Workflows for the tenant workflow and named two templates, `tenant-install` and `tenant-uninstall`, whose steps call commands owned by the services. It also said the engine keeps its workflow archive in the Postgres instance already in the cluster. Argo Workflows is not installed yet, and most of those commands do not exist: the tenant and repo rows are written only inside the installation worker's Pub/Sub loop (`services/app/worker/installations.ts`), a tenant's data key is made lazily by the score log writer (`services/scorelog-writer/scorelog_writer/keys.py`), and nothing deletes a tenant's rows, objects or key. The one step that has its own command is the history backfill, `python -m pr_miner backfill` (PR 226, ADR 0040). Postgres is Cloud SQL, reached through the Cloud SQL Proxy with IAM logins and no passwords, while the chart's Postgres archive reads a user name and password from a Secret. The staging cluster runs on GKE Autopilot with a tight quota in `riffle-workers`.

## Decision

- **Chart:** `argo-workflows` 2.0.20 from `https://argoproj.github.io/argo-helm` (Argo Workflows v4.1.7), installed by the Argo CD Application `infra/k8s/apps/staging/09-argo-workflows.yaml` at sync wave -2, beside KEDA and Kueue.
- **Controller only.** `server.enabled: false`: no UI, no API and no ingress. Workflows are read with `kubectl -n riffle-workers get workflows`.
- **Namespaces:** the controller runs in its own namespace `argo` and manages only `riffle-workers` (`--namespaced --managed-namespace=riffle-workers`). Workflow pods run there as the existing `tenant-workflow` service account, with priority class `riffle-workers`.
- **No workflow archive for now.** A finished workflow is kept 1 day after success and 7 days after failure (`ttlStrategy`); succeeded pods are removed at once, failed ones stay until the workflow goes. Their logs are in Loki (Alloy now also reads the `argo` namespace).
- **Small requests:** controller 50m CPU and 128Mi; Argo's init and wait containers 20m and 32Mi; at most 5 workflows run at once (`parallelism: 5`).
- **Small CRDs** (`crds.full: false`), applied as plain manifests, instead of the full ones that the chart applies with a pre-install hook Job.
- **Templates live in `riffle-workers`,** from `infra/k8s/platform/argo-workflows` through the Application `infra/k8s/apps/staging/17-tenant-workflow.yaml` (wave 2). A WorkflowTemplate must be in the namespace its workflows run in.
- **First template: `tenant-backfill`** (`infra/k8s/platform/argo-workflows/tenant-backfill.yaml`). It runs one pass of `python -m pr_miner backfill` in the pr-miner image, in the same pod as the `repo-backfill` CronJob (Cloud SQL Proxy beside it, the same settings), with 3 retries and backoff from 1 to 30 minutes, and a mutex so one runs at a time.
- **`tenant-install` and `tenant-uninstall` are added when their steps have commands,** each step calling the owning service's command, as ADR 0032 says. Until then the installation worker keeps writing the tenant and repo rows.
- **`app-github` may submit workflows in `riffle-workers` only:** a Role and RoleBinding in `infra/k8s/platform/argo-workflows/submit-rbac.yaml` (create, get, list, watch workflows; get, list templates). Nothing submits yet.

## Options not taken

| Option | Why not |
| --- | --- |
| Workflow archive in Cloud SQL, as ADR 0032 says | Needs a password login for the controller and a Secret for it, where the platform uses IAM logins only; the tenant steps are short and their outcome is in Postgres and Loki |
| Run argo-server for its UI | Another pod under the quota, and another way into the cluster to secure; `kubectl` is enough for a handful of workflows |
| Controller in `riffle-workers`, single-namespace mode | Its pod would count against the workers quota; ADR 0032 gives it its own namespace |
| Write `tenant-install` and `tenant-uninstall` now with placeholder steps | Steps that do not run the real command would look done and are not |
| Replace the `repo-backfill` CronJob with a CronWorkflow | PR 226 is not merged; the CronJob and the template can run side by side because claims are locked and leased |

## Consequences

- New Applications `argo-workflows` (wave -2) and `tenant-workflow` (wave 2), and the platform folder `infra/k8s/platform/argo-workflows`.
- `tenant-backfill` fails until PR 226 is merged and a pr-miner image built from it is tagged in `infra/k8s/platform/argo-workflows/kustomization.yaml`.
- The installation worker still writes rows directly, and nothing is deleted after an uninstall; the 30-day grace period of ADR 0032 is not enforced yet.
- `services/app` needs code to submit workflows; the rights for it are in place.
- Alloy reads the `argo` namespace.

## Revisit if

- The tenant steps get long or many enough that workflow history beyond 7 days is needed: turn the archive on, with a database login the platform can issue.
- People need to watch or retry workflows without `kubectl`: turn argo-server on, behind the same access as Argo CD.
- The install row, data key or deletion steps get their own commands: add `tenant-install` and `tenant-uninstall`.

## Open

- The commands for the other steps: write one installation event's rows from outside the Pub/Sub loop, make a tenant's data key, delete a tenant's rows and object prefix, destroy its key.
- Whether `tenant-install` passes the installation ID to the backfill, which today mines every pending request rather than one installation's.
- Who changes the installation worker to submit workflows, and when.
