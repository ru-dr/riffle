# Infra handover

- **Date:** 2026-11-28
- **Branch:** `infra/platform-services`
- **From:** #10 Deployment & CI/CD (infra)

The state of the production platform (ADR 0026, Kubernetes on GCP, project `riffle-infra-platform`,
region `us-east4`) and what is left, by who picks it up. Terraform is written and validated but has
**never been applied**: nothing exists in GCP yet.

## What is built

| Part | Where | What it does |
| --- | --- | --- |
| GCP platform | `infra/terraform` (`envs/staging`, `envs/staging-bootstrap`) | Network, GKE Autopilot (regional), Cloud SQL Postgres 17 (private IP only), Memorystore, buckets, KMS `tenant-kek`, Secret Manager, Pub/Sub from `infra/pubsub/topics.json`, one Google account per service, CI access, load balancer and Cloud Armor, alerts, team access |
| Cluster platform | `infra/k8s` (Argo CD app of apps from `main`) | Policies and quotas, service accounts, External Secrets, KEDA, Kueue, Argo Workflows, Gateway, database migrations, Loki, Tempo, Alloy, Grafana and dashboards, MLflow, weekly training (suspended), the services |
| intake | `services/intake` (Go) | GitHub webhooks: verify, dedupe, publish `pr-events` and `installation-events` |
| scorer | `services/scorer` (Python) | `pr-features` → history from `mined_prs` → the repo's own model (`riffle-outcome-<owner>-<repo>@champion`) or the global one (`riffle-outcome-setup-g@champion`) from MLflow → `score_results` → `score-results` and `score-log` (ADR 0027, 0029). Identical probabilities to the trainer branch's `riffle_scorer` on trainer-made models |
| Model promotion | `pipelines/training/outcome/promote.py`, CronJob `promote-models` | Daily: a new version becomes `@champion` only if not worse than the one it replaces; `@previous` kept for rollback; versions older than 90 days beyond the newest 5 deleted (ADR 0030). The weekly training CronJob registers its run with `register_model.py`. Rolls a champion back on its live numbers (ADR 0037) |
| Model health and retraining | `pipelines/training/outcome/health.py`, CronJob `model-health`; `riffle_trainer.retrain`, CronJob `retrain-models` | Daily 05:00: drift, live calibration and skill per tenant and repo into `model_health`, live numbers on the serving MLflow version; daily 07:00: the repo models marked due are retrained. Settings per tenant in `tenant_settings` (`rules`: `org_rules` `model.lifecycle`; `config`: `org_config` `monitoring.drift`). Both CronJobs run on the image `sha-366f6d9b5d5f` (ADR 0037). The dashboard's "Retrain now" requests (`retrain_requests`, ADR 0043) are trained by a Job created from the CronJob `retrain-requests` (`--requested-only`), which is suspended for good and is only a template; the hourly CronJob `retrain-dispatch` (`riffle_trainer.dispatch`, 50m CPU, no Kueue) creates that Job only when a request waits and none is active (ADR 0045). `retrain-dispatch` is suspended until the trainer tag is an image with `riffle_trainer.dispatch`: build one, set `newTag` in `platform/training/kustomization.yaml`, then set `suspend: false` |
| trainer (deploy only) | `infra/k8s/apps/staging/23-trainer.yaml` | The trainer service from branch `scorer/inference-and-trainer`, 0 replicas until a run is needed |
| scorelog-writer | `services/scorelog-writer` (Python) | `score-log` → Parquet per tenant and day, encrypted with each tenant's key (ADR 0024, ADR 0028) |
| Database | `infra/db/migrations` | `tenants`, `repos`, `score_results`, `tenant_keys`, `mined_prs` (the miner's 210 columns, checked against the contract); row-level security on every table; `riffle_readonly` for people |
| Contracts | `contracts/` | `pr_event`, `installation_event`, `pr_features`, `score_result`, `score_log`, the miner tables, config |
| Monitoring | `infra/terraform/modules/monitoring`, `infra/k8s/platform/dashboards` | Cloud Monitoring alerts (uptime, dead letters, backlog, intake, scorer, score log); Grafana "Riffle: live path" and "Riffle: logs" |
| Automatic staging deploys | `infra/k8s/apps/staging/17-image-updater.yaml` (ADR 0042) | Argo CD Image Updater moves each service Application to its newest `sha-*` image within a minute of the push: no deploy PR. The running tag is a Helm parameter on the Application, not in git. Argo CD polls git every 60s |
| Logging | `infra/k8s/apps/staging/12-alloy.yaml` | Every Riffle and platform pod's logs and the Kubernetes events to Loki (30 days), one `level` label for every format; a second copy in Cloud Logging. `infra/k8s/README.md`, Logs |

The live path, and what is missing from it:

```
GitHub ─► intake ──pr-events──► pr-miner ──pr-features──► scorer ──score-results──► app
         (built)                 (built)                 (built)  └──score-log──► scorelog-writer (built)
```

The pr-miner is built but not deployed yet (`infra/k8s/apps/staging/24-pr-miner.yaml` needs its first image
tag). Until then the scorer is tested by publishing `fixtures/pr_features/pull_request.opened.json`
by hand (`services/scorer/README.md`).

## How to check everything

Every CI job (`.github/workflows/ci.yml`) passed on this branch on 2026-11-28, run locally in containers
with CI's versions:

| Job | Result |
| --- | --- |
| `build` (site, Bun 1.3.14) | Built |
| `contracts` | `REFERENCE.md` up to date; 666 passed |
| `pipelines` | 641 + 50 + 5 + 12 + 151 passed |
| `model-gates` | Passed (two "reported only" rows are informational) |
| `logging` | 25 passed |
| `intake` (Go 1.27.4, race detector) | All packages ok, `gofmt` and `go vet` clean |
| `scorer` (with Postgres 17) | 51 passed, 1 skipped (needs the trained model: `RIFFLE_MODEL_DIR`) |
| `scorelog-writer` (with Postgres 17) | 24 passed |
| `aidev` | 117 passed, 3 skipped (network). The package and its job were removed later: AIDev is not ingested (ADR 0009) |
| `terraform` (1.9.8) | `fmt` clean, both roots valid |
| `images.yml` | intake, outcome-training, scorer, scorelog-writer images build |
| Workflows | `actionlint` clean |
| Kubernetes | All 19 Argo CD Applications and the Argo CD install render; 319 resources, 0 invalid (kubeconform, with the CRD catalog) |

The miner's tests need `git`, and two logging tests need `docker` and `git`; GitHub's runners
have both.

## Before the first apply (infra owner)

Steps in `infra/terraform/README.md`, Applying:

1. Agree the staging budget. Then create the state bucket and apply `envs/staging`, then `envs/staging-bootstrap`.
2. Add the hand-filled secrets (`terraform output secrets_to_fill_by_hand`): the GitHub App private key and client secret.
3. Set the three repository variables for `images.yml` (`GCP_WORKLOAD_IDENTITY_PROVIDER`, `GCP_CI_IMAGES_SERVICE_ACCOUNT`, `GCP_IMAGE_REGISTRY`).
4. Merge to `main`: Argo CD deploys only from `main`.
5. Service images need no tag change: Argo CD Image Updater deploys the newest `sha-*` build of each (ADR 0042; `infra/k8s/README.md`, Deploying a service). Only the training image's tag is put by hand, in `infra/k8s/platform/training/kustomization.yaml` (`newTag`).
6. `infra/fetch-credentials.sh` writes every password to `infra/credentials.local.md` (gitignored). Never commit it.
7. Change the Argo CD admin password, then delete `argocd-initial-admin-secret`. This is left until testing is done.

### Turning on automatic deploys on a running cluster (ADR 0042)

The cluster already runs. Apply steps 1 and 2 from the PR's branch **before** merging it, so the root
Application already ignores the parameters when the updater first writes them; then merge:

1. `envs/staging`: `terraform apply -target=module.identity -target=google_artifact_registry_repository_iam_member.image_updater_reads`
   (the `riffle-staging-image-updater` account, its Workload Identity link, its reader grant). A full
   `terraform plan` should show only these.
2. `envs/staging-bootstrap`: `terraform apply -target=helm_release.argocd -target=helm_release.root_app`
   (60s reconciliation; the root Application's `ignoreDifferences`). The controller and repo server
   restart by themselves.
3. Merge. The rest is git: the root Application creates `image-updater` (wave 3) and labels the
   services. Within a minute each service moves to its newest build in the registry.

Check: `kubectl -n argocd get imageupdaters` (Ready), `kubectl -n argocd logs deploy/argocd-image-updater`
(no `gar-token.sh` or 401/403 errors; "Setting new image to ..." lines), and the tag columns in
`infra/k8s/README.md`, Deploying a service. Rollback: same section, or remove `17-image-updater.yaml`
and the parameters.

## Pending, by who picks it up

### Infra (next owner)

| Item | Notes |
| --- | --- |
| Budget alert | No `google_billing_budget` in Terraform yet; needs a monthly amount |
| Tune scaling and size after testing | Requests, max pods, messages per pod, Cloud SQL tier, scale-to-zero for background services. Testing gives the numbers |
| Database connections | The scorer opens up to 16 per pod (`WORKERS`); 10 pods can exceed what a 1 vCPU instance allows. Cap per pod or add a pooler (PgBouncer) if testing shows it |
| Read replica, Redis cache for the dashboard | Only if testing shows the dashboard's reads slow the writes |
| Error tracking | Grouping exceptions across services; a tool is not chosen |
| Traces | Alloy and Tempo are ready (the chart sets `OTEL_EXPORTER_OTLP_ENDPOINT`); no service sends traces yet |
| Production environment | Only `envs/staging` exists. The prod settings are noted in the variables (`REGIONAL` Cloud SQL, `STANDARD_HA` Redis) |
| Re-wrapping tenant keys | When `tenant-kek` is rotated (ADR 0028, Open) |
| Cloud Logging copy | Kept on as the backup when the cluster is down; turning workload logs off there saves cost |
| Alerts and dashboard rows for new services | Add one as each service lands |

### GitHub App (app, intake)

| Item | Notes |
| --- | --- |
| `app-github` | Built (`services/app-github`, `infra/k8s/apps/staging/26-app-github.yaml`): reads `score-results`, posts a neutral check run with the band. Before it starts: put its first image tag and `GITHUB_APP_ID` in `26-app-github.yaml`, add the App key to Secret Manager, and give the App the "Checks: Read and write" permission. Installation events are consumed by `app-installations` (`services/app`) |
| `app-dashboard` and `app-installations` | Built in `services/app` (one image, `app`): the dashboard (`25-app-dashboard.yaml`) and the installation worker (`28-app-installations.yaml`, which writes `tenants` and `repos` from `installation-events`). To deploy: put the first `app` tag in both, add the client secret to `riffle-staging-github-app-client-secret`, and set the App's callback and setup URLs (`services/app/README.md`) |
| `outcome-events` | Intake publishes them (`contracts/outcome_event.schema.json`); the GitHub App must also subscribe to `push` events. The outcome labeler (`services/outcome-labeler`, ADR 0033) reads them; it is deployed at 0 replicas until its image tag is set and KEDA enabled (`27-outcome-labeler.yaml`) |
| Tenant rows | The `app-installations` worker (`services/app/worker`) writes `tenants` and `repos` from `installation-events`. Argo Workflows is installed (ADR 0041: `infra/k8s/apps/staging/09-argo-workflows.yaml`, controller only, in `argo`, workflows in `riffle-workers`) with one template, `tenant-backfill` (`infra/k8s/platform/argo-workflows`), which needs PR 226 merged and its pr-miner tag set. Not built: `tenant-install` and `tenant-uninstall` (their row, data key and deletion steps have no command of their own), the worker submitting workflows (`app-github` already may), deletion after the 30-day grace period. Not yet checked on the cluster: the controller starting under Autopilot, a `tenant-backfill` run end to end |

### Trainer and inference branch (`scorer/inference-and-trainer`)

| Item | Notes |
| --- | --- |
| Merging | It and this branch both change `services/scorer/README.md` and `services/scorer/requirements.txt`; whichever merges second resolves them. Merged. `scorer/` is the queue worker; `riffle_scorer/` is now only the model library the trainer uses (its HTTP API was removed, never deployed) |
| Images | Done: `images.yml` builds `outcome-trainer`. Put its first tag in `23-trainer.yaml`. The trainer trains repo models only; the weekly CronJob trains the global model |
| Repo runs and tenants | A repo run must set `app.tenant_id` to read that tenant's rows in `mined_prs` (`riffle_trainer/db.py`); global runs read the public corpus unchanged (ADR 0029) |
| `schema.sql` | Done: removed; the trainer and its README point to `infra/db/migrations/20261129000001_mined_prs.sql` |
| Global versions | `promote.py` holds a trainer's global version until it is tagged `gates=passed` (the bias gates of `model_gates.py`); decide who runs them |
| Single copy of the model code | Two loaders remain (`scorer/predict.py`, the notebook's copy; `riffle_scorer/bundle.py`, the trainer's). They had drifted (flag parsing, categorical columns); `bundle.py` now follows the notebook and `services/scorer/tests/test_one_model_code.py` fails CI if any encoding or probability differs |

### Data ingestion (pr-miner)

| Item | Notes |
| --- | --- |
| Two miner changes | Done: `pipelines/ingestion/repo_miner/library.py` (miner 7.3.0) takes the clone, the token and a saved setup; batch runs unchanged |
| The pr-miner service | Built (`services/pr-miner`, CI job `pr-miner`, image `pr-miner`): `pr-events` → a `mined_dataset` row → `pr-features` (ADR 0027), logging in as the GitHub App. To deploy: the first image tag in `infra/k8s/apps/staging/24-pr-miner.yaml`. Open: repo copies live in the pod's `/tmp` (syncing them to the `snapshots` bucket is a TODO). The repo-wide columns come from the history the backfill uploads to the `snapshots` bucket (ADR 0044; null until a repo is backfilled, and stale until it is backfilled again); `author_confirmed_maintainer` stays null (README) |
| Writing `mined_prs` | The public corpus load (from the team store), the pr-miner when a PR closes, the install backfill, the outcome labeller (ADR 0029). Until then every repo scores as if it had no history and the trainer has nothing to read |

### Explainer and LLM

| Item | Notes |
| --- | --- |
| Where reasons are made | Decided (ADR 0034): in the scorer, after the score is stored and published, from the model already in memory and the exact row it scored; time-boxed, never changes a score |
| Per-PR SHAP reasons, plain-language text per input | Built: `services/scorer/scorer/explain.py` (LightGBM TreeSHAP, top 5, templates for about 70 common inputs, a generic line for the rest) |
| Contract and storage | Built: `contracts/explanation.schema.json`, table `explanations` (migration `20261205000001`), `tenants.ai_review` |
| Optional LLM | Built (`services/explainer`, CI job, image, `29-explainer.yaml` at replicas 0). To turn on: add `riffle-staging-anthropic-api-key` by hand, apply Terraform (secret, subscription, identity), set the image tag, `LLM_ENABLED: 'true'`, replicas 1; each installation opts in with `UPDATE tenants SET ai_review = true` (or the Settings page). On demand since ADR 0038: the dashboard's "Ask AI" button calls `POST /explain` on 8080 (`EXPLAINER_URL` in `25-app-dashboard.yaml`, network policy `allow-dashboard-to-explainer`, app-dashboard backend `timeoutSec: 150`); the `explainer-score-results` subscription is only acknowledged unread, when its setting is present. Open: the hourly limit is per pod, no org_config reading yet, the subscription can be removed |
| Dashboard | Built: `services/app/components/explanation-slot.tsx` on the PR page |

### Testing

| Item | Notes |
| --- | --- |
| Real model | Upload with `register_model.py`, set the model version's `miner_version` tag, run the scorer's skipped test with `RIFFLE_MODEL_DIR` |
| End to end on GCP | Publish the fixture to `pr-features`; check `score_results`, the score log files and the dashboards |
| Real Pub/Sub | The services' Pub/Sub wiring is tested with fakes only |
| Load test | Gives the numbers for scaling, Cloud SQL size and cost (Infra above) |
| `db-proxy` login | Logging in as yourself with `gcloud sql generate-login-token` through `infra/k8s/tools/db-proxy.yaml` only works on GCP |
| Alloy in the cluster | The log rules were run in Alloy 1.22 on sample lines; check the labels on real pods |

### Training and models

| Item | Notes |
| --- | --- |
| Weekly CronJob | Registers its run now (`mlflow-skinny` is in the training image); the image is tagged, but it stays suspended until a data release is at `gs://riffle-infra-platform-staging-snapshots/releases/dataset_merged.parquet` (the bucket was empty on 2026-12-03) |
| `mlflow gc` | Weekly CronJob `mlflow-gc` (`infra/k8s/platform/mlflow/gc.yaml`): runs deleted more than 30 days ago are purged with their files. Not yet run against the live server; check the first Job's log |
| Live-accuracy rollback | Promotion uses validation skill; rolling back on live accuracy needs the outcome labeller |
| Training on the score log | The reader is built (`pipelines/training/score_log.py`: decrypts a tenant's files, one row per `delivery_id`, point-in-time joins onto `frames.py`'s frames). Nothing calls it yet: layer fits, `riffle_tenant_model_auc` and the drift monitor still need it wired in, and the trainer and training images carry no `cryptography` or `google-cloud-storage`/`google-cloud-kms`. The `trainer` account already reads the bucket and may use `tenant-kek` |
| Repo-specific model | For premium; the scorer serves `new_repos` only (`layer_weight` 0) |

## Open points in accepted decisions

ADRs 0024 to 0031 are accepted. Some leave points open: ADR 0025 left the workflow engine, the
grace period and key caching open (ADR 0032 settles them, ADR 0041 installs the engine and lists the
tenant steps still without commands), and ADR 0024 leaves the score log's retention open.

## Things to know

- **The database has no public IP.** People connect through `infra/k8s/tools/db-proxy.yaml` and
  `kubectl port-forward`, logging in as themselves (`infra/terraform/README.md`, From your laptop).
- **Grafana, Argo CD and MLflow have no public address.** Use `kubectl port-forward` (same section).
  Their data lives outside the cluster (buckets, Managed Prometheus, Cloud Monitoring, git), so a
  rebuilt cluster finds it again.
- **The Alloy chart runs its config through Helm's `tpl`.** Alloy's own templates are wrapped in Helm's
  raw-string markers; keep curly-brace pairs out of comments there.
- **The model's inputs are never stored in Postgres** (ADR 0024); they are in the score log only.
- **The Cloud SQL Proxy sidecar's health server is on 9801**, not its default 9090, which is the services' metrics port (`infra/k8s/charts/riffle-service`).
- **For staging, git does not say which build runs** (ADR 0042). The tag is a Helm parameter on each
  service Application, written by Image Updater; the `image.tag` in `infra/k8s/apps/staging` is only the
  starting value. A future production environment keeps deploy PRs.
- **Rules that apply to every change:** ADR rules in `docs/adr/PROMPT.md`; contract changes need
  `REFERENCE.md`, a row in `docs/contracts.md` and a version bump; branch names `<prefix>/<kebab>`.
