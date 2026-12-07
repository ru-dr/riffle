# k8s

What runs inside the GKE cluster, deployed by Argo CD from this folder (GitOps): a change
merged to `main` is applied to the cluster by Argo CD, never by hand. Terraform
(`infra/terraform/envs/staging-bootstrap`) only installs Argo CD and creates the namespaces and
their `riffle-platform-settings` ConfigMap.

Training jobs run under a bounded pool — that bound is a product invariant,
not a cost tweak.

## Layout

```
infra/k8s/
├── apps/staging/        one Argo CD Application per component (app of apps), numbered in deploy order
├── tools/               manifests people apply by hand when needed, never by Argo CD (db-proxy.yaml)
├── charts/riffle-service/  the shared Helm chart every Riffle service is deployed with
└── platform/            what the Applications that point here deploy (each folder is a Kustomization)
    ├── cluster-policies/   priority classes, default requests, quotas, network rules
    ├── identity/           the Kubernetes service accounts of the Riffle services
    ├── secrets/            a SecretStore and ExternalSecret per service
    ├── training-queues/    the Kueue queue training Jobs go through
    ├── gateway/            Gateway, routes, Cloud Armor and health checks on the backends
    ├── db-migrate/         the Job that applies infra/db/migrations and grants database roles
    ├── mlflow/             the model registry (Cloud SQL database mlflow, files in the models bucket)
    ├── argo-workflows/     the tenant workflow's templates, run by Argo Workflows in riffle-workers
    └── training/           the weekly global training CronJob, through Kueue
```

## Deploy order (sync waves)

| Wave | Application | What | Source |
| --- | --- | --- | --- |
| -3 | `cluster-policies` | Priority classes (serving > workers > batch), default requests, quotas on workers and ml, default-deny ingress plus the allowed paths | `platform/cluster-policies` |
| -3 | `identity` | 15 Kubernetes service accounts, each annotated with its Google account | `platform/identity` |
| -2 | `external-secrets` | External Secrets Operator 2.15.0 | Helm chart |
| -2 | `keda` | KEDA 2.21.1, its operator as the `keda` Google account | Helm chart |
| -2 | `kueue` | Kueue 0.20.8 (OCI chart) | Helm chart |
| -2 | `argo-workflows` | Argo Workflows v4.1.7 (chart 2.0.20), controller only, in `argo`; runs workflows in `riffle-workers` only (see Tenant workflow) | Helm chart |
| -1 | `secrets` | One SecretStore and ExternalSecret per service that needs secrets | `platform/secrets` |
| -1 | `training-queues` | Spot flavour, `training` ClusterQueue (16 CPU, 64 Gi), LocalQueue in `riffle-ml` | `platform/training-queues` |
| 0 | `gateway` | The load balancer on the fixed IP; `/webhook` and `/healthz` to intake, `/app` to the dashboard; Cloud Armor on both | `platform/gateway` |
| 1 | `db-migrate` | Migrations and grants, on every sync | `platform/db-migrate` |
| 2 | `loki`, `tempo` | Logs (30 days) and traces (14 days), stored in their buckets | Helm charts |
| 2 | `mlflow` | MLflow 3.18 with a Cloud SQL Proxy sidecar; `http://mlflow.riffle-ml.svc:5000` | `platform/mlflow` |
| 2 | `training` | Weekly global training CronJob (suspended) and the daily model promoter (see Training) | `platform/training` |
| 2 | `tenant-workflow` | The tenant workflow's WorkflowTemplates (`tenant-backfill`) and the rights `app-github` needs to submit them | `platform/argo-workflows` |
| 3 | `alloy`, `grafana` | Log, Kubernetes event and trace collection (see Logs); Grafana with its dashboard sidecar | Helm charts |
| 3 | `dashboards` | Grafana dashboards as ConfigMaps: `Riffle: live path` (intake, scorer, score-log writer, queues) and `Riffle: logs` (errors per service, one delivery's lines, platform errors, Kubernetes events) | `platform/dashboards` |
| 3 | `image-updater` | Argo CD Image Updater 1.5.0: deploys each service's newest `sha-*` image (see Deploying a service) | Helm chart |
| 4 | `intake` | The webhook front door (`services/intake`), at least 1 warm pod, HPA on CPU | `charts/riffle-service` |
| 4 | `scorer` | Ranks PRs from `pr-features` with the MLflow champion (`services/scorer`), Cloud SQL sidecar, KEDA on its backlog | `charts/riffle-service` |
| 4 | `trainer` | The trainer service (`services/trainer`): trains from `mined_prs` on request; 0 replicas until needed (see Training) | `charts/riffle-service` |
| 4 | `scorelog-writer` | `score-log` to Parquet per tenant and day, encrypted with the tenant's key (`services/scorelog-writer`), Cloud SQL sidecar, KEDA | `charts/riffle-service` |

Argo CD waits for each wave to be healthy before the next (configured in
`infra/terraform/envs/staging-bootstrap/values/argocd.yaml`). It looks at `main` every 60s
(`timeout.reconciliation`, same file).

## Namespaces

Made by Terraform, each with the `riffle-platform-settings` ConfigMap (Cloud SQL connection
name, Redis host and port, topic, subscription and bucket names, the tenant key id, the image
registry). Workloads read it with `envFrom: - configMapRef: { name: riffle-platform-settings }`,
so no manifest hard-codes an environment's resource names.

| Namespace | Runs | Priority class |
| --- | --- | --- |
| `riffle-gateway` | The Gateway | — |
| `riffle-serving` | intake, scorer, explainer, app-github, app-dashboard | `riffle-serving` |
| `riffle-workers` | pr-miner, outcome-labeler, scorelog-writer, tenant-workflow, db-migrate | `riffle-workers` |
| `riffle-ml` | retrain, trainer, mlflow | `riffle-batch` (training), `riffle-workers` |
| `observability` | Loki, Tempo, Alloy, Grafana | — |
| `argo` | The Argo Workflows controller (its workflows run in `riffle-workers`) | — |

## Logs

Alloy (`apps/staging/12-alloy.yaml`) reads the logs of every pod in the Riffle namespaces
(`riffle-serving`, `riffle-workers`, `riffle-ml`) and the platform's (`argocd`, `observability`,
`external-secrets`, `keda`, `kueue-system`, `argo`) through the Kubernetes API, plus their Kubernetes
events, and sends them to Loki. Kept 30 days.

| Label | Value |
| --- | --- |
| `namespace`, `pod`, `container` | Where the line came from |
| `service` | The pod's `app.kubernetes.io/name` (else its `app` label, else its Job's name) |
| `level` | `debug`, `info`, `warning` or `error`, whatever the format: JSON `level` (Riffle's services), JSON `severity` (Cloud SQL Proxy), logfmt `level=` (Argo CD), klog's first letter. Lines with no level have none |
| `job="kubernetes-events"` | Kubernetes events (OOMKilled, BackOff, FailedScheduling ...); `level` is `warning` or `info` |

`delivery_id` and `tenant_id` are structured metadata, not labels, so they can be searched without
a label per PR: `{namespace="riffle-serving"} | delivery_id="<id>"`. In Grafana: **Riffle: logs**,
or Explore with the Loki data source. A service logs JSON lines on stdout with `level`, `msg`,
`delivery_id` and `tenant_id` to get all of this.

## Deploying a service: the shared chart

Every Riffle service is deployed with `charts/riffle-service`, from an Application in
`apps/staging` (see `20-intake.yaml`) that sets only what differs. The chart does what the
platform expects, so a service cannot forget it:

| The chart | Value |
| --- | --- |
| Runs the pod as the service account from `platform/identity` (`serviceAccountName: <name>`), never its own | `name` |
| Labels pods `app.kubernetes.io/name: <name>` (the network rules match on it) | `name` |
| Reads `riffle-platform-settings`, and `<name>-secrets` when asked | `secrets: true` |
| Adds the Cloud SQL Proxy sidecar and sets `DB_HOST`, `DB_PORT`, `DB_USER` (no password); the service sets `app.tenant_id` per transaction. The proxy's health server is on 9801, so it never takes the service's metrics port 9090 | `cloudSql.enabled: true` |
| Makes a Service for the port, with readiness and liveness probes | `port`, `probes` |
| Lets Managed Prometheus scrape `/metrics` on the port named `metrics` (`PodMonitoring`) | `metricsPort` |
| Sets `OTEL_EXPORTER_OTLP_ENDPOINT` to Alloy, for traces | `otlpEndpoint` |
| Scales on CPU (HPA) or on Pub/Sub backlog (KEDA), never below 1 warm pod | `autoscaling.hpa` or `autoscaling.keda` |
| Keeps a pod up during upgrades (PodDisruptionBudget), rolls out without dropping below the current count, spreads pods over zones | `pdb` |
| Runs as non-root with a read-only filesystem (a writable `/tmp`); an image whose `USER` is a name needs its numeric id | `runAsUser` |

The chart refuses to render without `name`, `image.repository` and `image.tag`, with both HPA
and KEDA, or with KEDA but no subscription.

Services still to write follow `services/<name>/README.md`.

### New builds deploy themselves (ADR 0042)

A merge to `main` is live in staging in about five minutes, with no deploy PR:

1. `images.yml` pushes `sha-<12 hex>` of each changed image to Artifact Registry.
2. Argo CD Image Updater (`apps/staging/17-image-updater.yaml`) checks every minute. For each
   Application labelled `riffle/auto-deploy: 'true'` it reads the Application's
   `argocd-image-updater.argoproj.io/*` annotations, lists the image's tags matching
   `^sha-[0-9a-f]{12}$` and takes the newest build (`newest-build`).
3. It writes that image to the Application as the Helm parameters `image.repository` and
   `image.tag` (write-back `argocd`, no commit). Parameters win over `valuesObject`, and the root
   Application ignores `/spec/source/helm/parameters` (`RespectIgnoreDifferences`), so self-heal
   does not undo it.
4. The Application rolls the Deployment out.

So for staging, **the tag in git is only the first and fallback value**. What runs:

```bash
kubectl -n argocd get applications -l riffle/auto-deploy=true \
  -o custom-columns='APP:.metadata.name,TAG:.spec.source.helm.parameters[?(@.name=="image.tag")].value'
kubectl -n argocd logs deploy/argocd-image-updater --since=10m   # "Setting new image to ..."
```

A new service: copy the label and the annotations block from `20-intake.yaml` (alias = the
Application's name). trainer and explainer, at 0 replicas, also set `<alias>.force-update`.
The training image (`platform/training`, `newTag`) is not automated: change it by PR.

**Hold back or roll back a build:**

1. Remove the `riffle/auto-deploy` label from the Application in git and merge (the updater stops
   touching it; nothing else changes).
2. Then either pin an older build, which the updater no longer moves:
   `kubectl -n argocd patch application <app> --type merge -p '{"spec":{"source":{"helm":{"parameters":[{"name":"image.tag","value":"sha-<old>","forceString":true}]}}}}'`
   (the `image.repository` parameter is dropped by this merge; the one in `valuesObject` is the same),
   or remove the parameters so the `image.tag` in git applies:
   `kubectl -n argocd patch application <app> --type json -p '[{"op":"remove","path":"/spec/source/helm/parameters"}]'`.
3. To resume, put the label back. The updater moves the service to the newest build again.

To stop it for everything: remove the label from every Application, or delete
`17-image-updater.yaml` (the parameters already written stay until removed as in step 2).

## Training

`platform/training` runs the outcome model container (`infra/docker/outcome-training`, the same
one that runs on a laptop) every Sunday at 02:00 UTC as a Job in the Kueue queue `training`:
fetch the data release from the snapshots bucket, train and run the gates, register the run in
MLflow with `register_model.py` (no alias: `promote-models` decides `@champion`; a weaker run
is not registered and the job still succeeds), then copy the results to
`gs://<models bucket>/runs/<job name>/`. A failed gate stops the run at once; a Spot preemption
starts it again.

`promote-models` (`platform/training/promote.yaml`) runs `pipelines/training/outcome/promote.py`
daily at 06:00 UTC as the `retrain` account (ADR 0030). It is the only thing that moves `@champion`. For every `riffle-outcome-*` model, the newest
undecided version becomes `@champion` only if its validation skill is not worse than the one it
replaces; the replaced one becomes `@previous`, and a worse one is tagged rejected. Versions older
than 90 days beyond `@champion`, `@previous` and the newest 5 are deleted. Rollback:
`python promote.py --rollback <model> --apply` through `kubectl -n riffle-ml port-forward svc/mlflow 5000:5000`.
It also rolls a champion back on its own when its live skill falls below its validation skill by
more than the tenant's `auto_rollback` rule allows (ADR 0037).

`model-health` (`platform/training/model-health.yaml`, daily 05:00 UTC, `retrain` account) runs
`pipelines/training/outcome/health.py`: drift, live calibration and skill per tenant and repo into
`model_health`, and the live numbers on the serving MLflow version for `promote-models`. It also
measures the global model's drift, pooled over every active tenant (each read under its own row-level
security, only aggregates kept), into one `global_model_health` row a day, and marks a global retrain
due when it drifts (ADR 0047; platform settings `RIFFLE_GLOBAL_DRIFT_*` and `RIFFLE_GLOBAL_RETRAIN_*`).
`retrain-models` (`platform/training/retrain-models.yaml`, daily 07:00 UTC, `trainer` account,
Kueue queue `training`, Spot) retrains the repo models it marked due; a day with nothing due ends
in seconds. Both run, on the images tagged in `platform/training/kustomization.yaml`. `retrain-requests`
(`platform/training/retrain-requests.yaml`, same account, queue and image) trains the "Retrain now"
requests admins make on the dashboard (`retrain_requests`, ADR 0043) and nothing else. It is suspended
for good and is only a template (ADR 0045): `retrain-dispatch` (`platform/training/retrain-dispatch.yaml`,
hourly, 50m CPU and 192 MiB on Spot, no Kueue, `trainer` account) checks whether a request waits and only
then creates one Job from it, as `kubectl create job --from=cronjob/retrain-requests` does, unless one
is still active; that Job keeps the queue label and goes through Kueue. Its Role allows only get on
`cronjobs/retrain-requests` and list and create on Jobs in `riffle-ml`, bound to the `trainer` account;
the dispatcher is the only `trainer` pod that mounts an API token. With `RIFFLE_GLOBAL_RETRAIN_DISPATCH`
set (staging only), it also creates one Job from `cronjob/global-training` when the newest
`global_model_health` row is due and not yet dispatched and no `global-training` Job is active, and sets
`dispatched_at` (ADR 0047); its Role then also allows get on `cronjobs/global-training`. Such a Job
needs the data release below like the weekly one. `retrain-dispatch` is suspended until
the trainer tag is an image with `riffle_trainer.dispatch`. The queue
covers `ephemeral-storage` as well as CPU and memory: Autopilot adds that request to every
container, and Kueue admits nothing that asks for a resource its queue does not cover.

The trainer service (`apps/staging/23-trainer.yaml`, `services/trainer` on branch
`scorer/inference-and-trainer`) trains from `mined_prs` on request and registers versions without an
alias, for the promoter to decide. It runs with 0 replicas: scale it to 1 to train, then back to 0
(the commands are at the top of the Application). Its image is added to `images.yml` once that
branch merges.

`global-training` ships suspended, and stays so until step 2 is done (the snapshots bucket was
empty on 2026-12-03). To turn it on:

1. The `images` workflow (`.github/workflows/images.yml`) builds the training image
   (`outcome-training`) and, on `main`, pushes it to Artifact Registry as `sha-<commit>`. Put
   that tag, shown in the run's summary, in `platform/training/kustomization.yaml` (`newTag`).
   This tag is not moved by Image Updater: it changes by PR.
2. A data release is copied to `gs://<snapshots bucket>/releases/dataset_merged.parquet`
   (the `DATA_RELEASE` setting in the CronJob).
3. `suspend: false` in `platform/training/global-training.yaml`.

To start one run by hand: `kubectl -n riffle-ml create job --from=cronjob/global-training train-now`.

`mlflow-gc` (`platform/mlflow/gc.yaml`) runs `mlflow gc --older-than=30d` on Sundays at 05:00 UTC
as the `mlflow` account: runs deleted more than 30 days ago (promote-models deletes old versions and
marks their runs deleted) lose their metadata and their files in the models bucket.

Not here yet: a trigger on new labels. Drift triggers repository retrains (ADR 0037) and global
retrains (ADR 0047).

## Tenant workflow

ADR 0032 runs a tenant's install and uninstall steps on Argo Workflows; ADR 0041 says how it is installed.
`apps/staging/09-argo-workflows.yaml` installs the controller only (no argo-server: no UI, no API, no
ingress) in the namespace `argo`. It manages `riffle-workers` only, where every workflow pod runs as the
`tenant-workflow` account with priority `riffle-workers`, is labelled `app.kubernetes.io/name: tenant-workflow`, and
must stay non-root (the template sets `runAsUser`, since Argo's executor image has no numeric user). There is no
workflow archive: a workflow is kept 1 day after success and 7 days after failure, and its logs are in Loki. At most
5 run at once.

| Template | What it runs | State |
| --- | --- | --- |
| `tenant-backfill` | One pass of `python -m pr_miner backfill` (ADR 0040) in the pr-miner image, beside the Cloud SQL Proxy, as the `repo-backfill` CronJob does; 3 retries with backoff, one at a time | Needs PR 226 merged and its pr-miner tag in `platform/argo-workflows/kustomization.yaml` |
| `tenant-install`, `tenant-uninstall` | Not written: the row, data key and deletion steps have no command of their own yet (ADR 0041, Open). The installation worker (`apps/staging/28-app-installations.yaml`) writes the rows meanwhile | — |

```bash
kubectl -n riffle-workers get workflows                       # what ran, and how it ended
kubectl -n riffle-workers create -f - <<'YAML'                 # start one tenant-backfill by hand
apiVersion: argoproj.io/v1alpha1
kind: Workflow
metadata: { generateName: tenant-backfill- }
spec: { workflowTemplateRef: { name: tenant-backfill } }
YAML
```

`app-github` (the installation worker's account) may create and read Workflows in `riffle-workers`
(`platform/argo-workflows/submit-rbac.yaml`); nothing submits yet. A new template goes in `platform/argo-workflows`
and its `kustomization.yaml`; set its image through the `images` list there (`kustomizeconfig.yaml` teaches
Kustomize where a WorkflowTemplate's image is).

## Adding things

- A migration: add the file to `infra/db/migrations` **and** to `platform/db-migrate/kustomization.yaml`
  (Kustomize cannot glob).
- A service that uses the database: add its user to `platform/db-migrate/grants.sql`, as well
  as `database = true` in `infra/terraform/envs/staging/09-identity.tf`.
- A secret for a service: grant it in `09-identity.tf`, then add it to that service's
  ExternalSecret in `platform/secrets`.
- A Grafana dashboard: add its JSON to `platform/dashboards` and an entry to its
  `kustomization.yaml`. Dashboards are read-only in Grafana; change them in git. Alerts are in
  Terraform (`infra/terraform/modules/monitoring`), not in Grafana.

## Troubleshooting

| Symptom | Look at |
| --- | --- |
| An Application stays OutOfSync or Degraded | Argo CD UI: the resource's events |
| `SecretSyncedError` on an ExternalSecret | The secret has no value yet (filled by hand), or the service lacks access in `09-identity.tf` |
| A pod restarts or stays Pending | Grafana, Riffle: logs, Kubernetes events (OOMKilled, FailedScheduling, BackOff) |
| `db-migrate` fails | Its pod's logs: `migrate` (SQL), `cloud-sql-proxy` (login), `grants` (roles) |
| `/webhook` returns 403 | Cloud Armor: the caller is not in GitHub's hook ranges (`github_hook_ranges`) |
| Route shows unresolved backends | The service's Service does not exist yet |
| A new build is not deployed | `kubectl -n argocd logs deploy/argocd-image-updater`: registry login (`gar-token.sh`, the `image-updater` Google account's reader grant), tag not matching `^sha-[0-9a-f]{12}$`, or the Application lacks the `riffle/auto-deploy` label |
| A service went back to an old tag | Someone removed its Helm parameters; the updater puts the newest back within a minute if the label is there |
