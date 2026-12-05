# Handbook

How Riffle works as it is built today, how to deploy and operate it, and what to do when something
goes wrong. It is written for the people who run and change the system. It links to the file that
owns each fact instead of copying it; where this handbook and a service's `README.md` disagree, the
README (and the code) is right.

- **State on:** 2026-12-04, `main` at PR #224, with open PRs #204, #225 and #226 described where
  they matter.
- **Environment:** one, `staging`, on GCP project `riffle-infra-platform`, region `us-east4`
  (ADR 0026). There is no production environment yet.
- **Start here for infrastructure:** [`docs/infra-handover.md`](infra-handover.md), then
  [`infra/terraform/README.md`](../infra/terraform/README.md) and
  [`infra/k8s/README.md`](../infra/k8s/README.md).

The root [`README.md`](../README.md) describes the target system. Parts of it are not built (the
`Makefile`, `.env.example`, `libs/features/`, `make replay`, `make train`, a local Compose stack for
the services); do not assume they work.

## Contents

1. [The request path](#the-request-path)
2. [Services](#services)
3. [Outcomes and labels](#outcomes-and-labels)
4. [The score log](#the-score-log)
5. [Model lifecycle](#model-lifecycle)
6. [History backfill](#history-backfill)
7. [Deploying](#deploying)
8. [Pausing and resuming staging](#pausing-and-resuming-staging)
9. [Access](#access)
10. [Runbooks](#runbooks)
11. [Where each invariant is enforced](#where-each-invariant-is-enforced)
12. [Conventions](#conventions)

## The request path

```
GitHub ─webhook─► intake ─pr-events─► pr-miner ─pr-features─► scorer ─┬─► score_results (Postgres)
                    │                                                 ├─score-results─► app-github ─► check run "Riffle"
                    │                                                 ├─score-log────► scorelog-writer ─► encrypted Parquet
                    │                                                 └─► explanations (SHAP reasons, attribution)
                    ├─outcome-events──────► outcome-labeler ─► mined_prs label columns
                    └─installation-events─► app-installations ─► tenants, repos

dashboard (app-dashboard) ◄─ score_results, explanations, mined_prs, GitHub, Loki
dashboard "Ask AI" ─POST /explain─► explainer (optional, off by default) ─► explanations.llm_summary
```

| Step | Service | What happens | Owner of the detail |
| --- | --- | --- | --- |
| 1 | `intake` (Go) | Verifies the signature, claims the delivery in Redis, publishes `PrEvent`, `OutcomeEvent` or `InstallationEvent`, answers inside 10 seconds | [`services/intake/README.md`](../services/intake/README.md) |
| 2 | `pr-miner` | Mines the PR at the event's `head_sha` with the repo miner's own code into a `mined_dataset` row; publishes `PrFeatures`. No LLM, Semgrep, OSV or SZZ (ADR 0027) | [`services/pr-miner/README.md`](../services/pr-miner/README.md) |
| 3 | `scorer` | Adds the repo's earlier rows from `mined_prs`, builds the 161 inputs with the training code, scores with the repo's own `@champion` model or the global one, ranks, stores `score_results`, publishes `ScoreResult` and `ScoreLog`, then writes SHAP reasons and attribution to `explanations` (ADRs 0029, 0034, 0035) | [`services/scorer/README.md`](../services/scorer/README.md) |
| 4 | `app-github` | Posts one neutral check run named Riffle on the head commit with the band only (ADR 0020) | [`services/app-github/README.md`](../services/app-github/README.md) |
| 5 | `app-dashboard` | The ranked queue, the PR page with reasons, attribution graph and score history, the Settings page (ADR 0036) | [`services/app/README.md`](../services/app/README.md) |
| 6 (optional) | `explainer` | On a click on "Ask AI", for opted-in installations only: a short AI summary of the stored reasons (ADRs 0034, 0038) | [`services/explainer/README.md`](../services/explainer/README.md) |

Topics and subscriptions are declared once in [`infra/pubsub/topics.json`](../infra/pubsub/topics.json)
and created by Terraform. Every message carries the attributes `delivery_id`, `tenant_id` and
`schema`, and the contracts in [`contracts/`](../contracts) define every body
([`contracts/REFERENCE.md`](../contracts/REFERENCE.md)). Ordering keys keep one PR's, one
repository's and one installation's events in order (intake README).

A tenant is one GitHub App installation; `tenant_id` is the installation id. Every table has forced
row-level security keyed on it ([`infra/db/README.md`](../infra/db/README.md), ADR 0025).

## Services

| Service | Namespace | Application | Scales on | Allowed to fail? |
| --- | --- | --- | --- | --- |
| `intake` | `riffle-serving` | `20-intake.yaml` | CPU (HPA), at least 1 warm pod | No: GitHub gives 10 seconds |
| `scorer` | `riffle-serving` | `21-scorer.yaml` | KEDA, `scorer-pr-features` backlog | No: an unranked PR is a broken promise |
| `scorelog-writer` | `riffle-workers` | `22-scorelog-writer.yaml` | KEDA | Yes: rows wait in the queue |
| `trainer` | `riffle-ml` | `23-trainer.yaml` | 0 replicas; scaled by hand for a run | Yes |
| `pr-miner` | `riffle-workers` | `24-pr-miner.yaml` | KEDA | Slow is fine; a failure is retried, then the PR is left unranked |
| `app-dashboard` | `riffle-serving` | `25-app-dashboard.yaml` | 2 replicas | No |
| `app-github` | `riffle-serving` | `26-app-github.yaml` | KEDA | Yes: checks catch up on redelivery |
| `outcome-labeler` | `riffle-workers` | `27-outcome-labeler.yaml` | KEDA | Yes: labels arrive later |
| `app-installations` | `riffle-serving` | `28-app-installations.yaml` | 1 replica | Yes: events wait in the queue |
| `explainer` | `riffle-serving` | `29-explainer.yaml` | 1 replica when on | Yes: quality only |

All Applications are in [`infra/k8s/apps/staging/`](../infra/k8s/apps/staging) and use the shared
chart [`infra/k8s/charts/riffle-service`](../infra/k8s/charts/riffle-service), which sets the
service account, the Cloud SQL Proxy sidecar, probes, metrics scraping and autoscaling
(`infra/k8s/README.md`, "Deploying a service"). [`services/README.md`](../services/README.md) lists
each service's responsibility.

Every service logs JSON lines on stdout with `level`, `msg`, `delivery_id` and `tenant_id`, and
serves `/healthz`, `/readyz` on 8080 and `/metrics` on 9090 (the dashboard serves
`/app/healthz` and `/app/readyz` on 3000). Metric names are in each README.

### Scoring rules worth knowing

- **Which model:** a `pro` tenant's repo with a registered `riffle-outcome-<owner>-<repo>@champion`
  uses it (`seen_repos` bundle, `layer_weight` 1); everything else uses
  `riffle-outcome-setup-g@champion` (`new_repos`, `layer_weight` 0). MLflow is checked every minute;
  if it is down the loaded model stays.
- **Plans:** `free` or `pro` in `tenants.plan`; entitlements in the view `plan_entitlements`
  (`infra/db/README.md`). Free ranks 5 enabled repositories and uses the global model only. There
  is no billing: set a plan by hand with
  `UPDATE tenants SET plan = 'pro' WHERE tenant_id = '<installation id>';`.
- **Settings** (ranking mode, band shares, `min_scored_prs`, repositories on or off, AI summary)
  are saved by an installation admin on the dashboard and read by the scorer within 60 seconds.
  They change order and bands only, never the model's inputs (ADR 0036).
- **Unranked reasons:** `not_outside_contributor`, `repo_disabled`, `plan_limit`,
  `model_unavailable`, `invalid_input`, `scoring_failed`. Every one is still stored, published and
  shown (scorer README, "What happens to a message").

## Outcomes and labels

The outcome labeller ([`services/outcome-labeler/README.md`](../services/outcome-labeler/README.md),
ADR 0033) turns `OutcomeEvent`s into the label columns of `mined_prs`, with the repo miner's own
label code (`pipelines/ingestion/repo_miner/labels.py`, `merge_labels.py`):

| Event | What it does |
| --- | --- |
| `pr_closed` | Merge-outcome labels from the PR and its timeline (rules only); keeps the merged PR's commits and files |
| `pr_reopened` | Clears the PR's outcome |
| `push` to the default branch | Matches each commit against PRs merged in the last 90 days for reverts and hotfixes |
| `check_suite` on the default branch | The merge commit's CI, for `label_ci_fail` |

It only updates rows that exist. What it learns about a PR whose `mined_prs` row is not there yet
waits in `outcome_prs` and is written when the row appears. On `main`, the pr-miner publishes
open-PR rows without storing them, so tenant rows of `mined_prs` come from the history backfill
(below, PR #226). Null is not a pass: an unobserved label stays null.

The GitHub App must subscribe to `pull_request`, `check_suite` and `push` events for outcomes to
arrive (intake README, "Known limits").

## The score log

The scorer publishes every score with its 161 inputs to `score-log`; the model's inputs are never
stored in Postgres (ADR 0024). `scorelog-writer`
([`services/scorelog-writer/README.md`](../services/scorelog-writer/README.md)) batches them per
tenant and day into Parquet, encrypts each file with the tenant's own data key from `tenant_keys`
(wrapped by KMS `tenant-kek`, ADR 0028), and writes
`gs://<score-log bucket>/score_log/tenant=<id>/date=<YYYY-MM-DD>/...parquet.enc`. Files are only
created, never overwritten. A publish failure on `score-log` never blocks a score; it is counted in
`riffle_score_log_dropped_total`.

Not built yet: the training loader for the log, re-wrapping keys after a `tenant-kek` rotation,
and a retention rule (ADR 0024, Open).

## Model lifecycle

The outcome model is setup G (ADR 0023), trained by
[`pipelines/training/outcome/`](../pipelines/training/outcome) and registered in MLflow
(`http://mlflow.riffle-ml.svc:5000`). The scheduled jobs in
[`infra/k8s/platform/training/`](../infra/k8s/platform/training) keep it current (ADRs 0030, 0037):

| UTC | CronJob | Code | What it does |
| --- | --- | --- | --- |
| Sun 02:00 | `global-training` (**suspended**) | `infra/docker/outcome-training`, `register_model.py` | Trains the global model from the data release, runs the gates, registers a version without an alias. Stays suspended until `gs://<snapshots bucket>/releases/dataset_merged.parquet` exists (the bucket was empty on 2026-12-03) |
| daily 05:00 | `model-health` | `pipelines/training/outcome/health.py` | Per tenant and repo: drift (PSI), live skill and calibration on known outcomes into `model_health`; live numbers on the serving MLflow version; marks repos due for retraining |
| daily 06:00 | `promote-models` | `pipelines/training/outcome/promote.py` | The only writer of `@champion` and `@previous`. A new version serves only if not worse than the one it replaces; rolls a champion back when its live skill drops past the tenant's `auto_rollback` rule; prunes old versions |
| daily 07:00 | `retrain-models` | `services/trainer/riffle_trainer/retrain.py` | Retrains the repo models `model-health` marked due, one at a time, through the Kueue queue `training` on Spot |
| hourly | `retrain-dispatch` (**suspended** until the trainer tag has it) | `services/trainer/riffle_trainer/dispatch.py` | A small pod (50m CPU, no Kueue) that checks for "Retrain now" requests (`retrain_requests`, ADR 0043). None: it exits. Some: it creates one Job from `retrain-requests` (suspended for good, only a template; `retrain.py --apply --requested-only` through the Kueue queue `training` on Spot) unless one is still active (ADR 0045) |
| Sun 05:00 | `mlflow-gc` | `infra/k8s/platform/mlflow/gc.yaml` | Purges MLflow runs deleted more than 30 days ago |

Per-tenant settings live in `tenant_settings.rules` (`org_rules` `model.lifecycle`) and
`tenant_settings.config` (`org_config` `monitoring.drift`); `pipelines/training/lifecycle.py`
lays them over the contract defaults. PR #225 (ADR 0039, open) adds a Model section to the
Settings page to edit them; until it merges, the defaults apply unless set in the database.

The trainer service ([`services/trainer/README.md`](../services/trainer/README.md)) also trains a
repo model on request: scale `deploy/trainer` in `riffle-ml` to 1, `POST /train`, follow
`GET /jobs/<id>`, scale back to 0 (the commands are at the top of `23-trainer.yaml`). It only
trains repo models for `pro` tenants, never promotes, and refuses fewer than
`RIFFLE_MIN_TRAIN_PRS` usable rows.

**Manual model operations** (through `kubectl -n riffle-ml port-forward svc/mlflow 5000:5000`):

```bash
cd pipelines/training/outcome
python register_model.py --tracking-uri http://localhost:5000 --note "<why>"   # upload a trained bundle
python promote.py --tracking-uri http://localhost:5000 --apply                 # decide @champion now
python promote.py --tracking-uri http://localhost:5000 --rollback riffle-outcome-setup-g --apply
```

Set the `miner_version` tag on a new global version (scorer README, "Uploading the model"), or the
scorer cannot refuse rows from another miner MAJOR version. Run one job now with
`kubectl -n riffle-ml create job --from=cronjob/<name> <name>-now`.

## History backfill

> Described as in PR #226 (`miner/install-backfill`, ADR 0040). Not on `main` yet.

A new installation has no tenant rows in `mined_prs`, so its repos score as if they had no history,
bands wait for `min_scored_prs` scores, and the trainer has nothing to read. The backfill fills
that:

- **Requests:** a trigger on `repos` sets a row of the new table `repo_backfills`
  (migration `20261211000001_repo_backfills.sql`) to `pending` when a repo is inserted enabled
  (install, repository added) or switched from off to on on the Settings page. The job also queues
  any enabled repo without a row.
- **Worker:** the CronJob `repo-backfill` (`infra/k8s/platform/backfill`, Application
  `30-backfill.yaml`, every 5 minutes, `concurrencyPolicy: Forbid`) runs the pr-miner image as
  `python -m pr_miner backfill` under the `tenant-workflow` service account.
- **Rows:** the batch miner's `mine_repo()` in window mode: closed PRs from the last
  `BACKFILL_DAYS` (90), at most `BACKFILL_MAX_PRS` (500), merge-outcome labels on; LLM, Semgrep, OSV
  and SZZ off. Each row is checked against `mined_dataset` and upserted; a row is only replaced by
  one observed as late or later, so reruns are idempotent.
- **Rescore:** when a request finishes, or fails, one `PrEvent` (`synchronize`) per open PR goes to
  `pr-events` with `delivery_id` `rescan-<tenant>-<repo_id>-<epoch>:<pr>`.
- **Limits:** one repo at a time; tenants take turns; a request is deferred to the rate-limit reset
  when fewer than 1500 core requests are left; retries after 5 and 30 minutes, then `failed`
  (404, 410 and 451 fail at once); a run stops claiming after 3 hours.

To turn it on after #226 merges: apply Terraform (`tenant-workflow` may publish to `pr-events`), put
the new `pr-miner` image tag in `infra/k8s/platform/backfill/kustomization.yaml`, set
`suspend: false` in `repo-backfill.yaml`, and run it once with
`kubectl -n riffle-workers create job --from=cronjob/repo-backfill repo-backfill-now`.

Open: progress is not shown on the dashboard; the pr-miner's `history.partial.jsonl` is still not
written, so its repo-wide columns stay null for live rows (ADR 0027, Open).

## Deploying

Argo CD deploys `infra/k8s` from `main` (app of apps, root Application `riffle-staging-root`). A
change reaches the cluster only by merging to `main`; never apply by hand, or self-heal undoes it.

**A service change, today:**

1. Merge the service PR. [`.github/workflows/images.yml`](../.github/workflows/images.yml) builds
   the image and, on `main`, pushes `us-east4-docker.pkg.dev/riffle-infra-platform/riffle-staging/<image>:sha-<12 hex>`;
   the tag is in the run's summary.
2. Open a tag-bump PR on a branch such as `infra/deploy-<pr>-<sha7>`, titled
   `infra: deploy PR <n> in staging`, that changes only `image.tag` in the service's Application
   in `infra/k8s/apps/staging/` (PR #224 is an example: the `app` image is used by both
   `25-app-dashboard.yaml` and `28-app-installations.yaml`).
3. Merge it. Argo CD syncs within a few minutes.
4. Check that the live image equals git:
   `kubectl -n <namespace> get deploy <name> -o jsonpath='{.spec.template.spec.containers[0].image}'`.

The training images (`outcome-training`, `outcome-trainer`) are set in
`infra/k8s/platform/training/kustomization.yaml` (`newTag`), not in an Application.

**Automatic deploys (pending):** PR #204 adds Argo CD Image Updater, which moves each service's
`image.tag` to its newest `sha-*` build without a tag-bump PR. Its ADR is numbered 0036 in that
PR, which clashes with the accepted ADR 0036 on `main` (editable installation settings); it needs
a free number before it merges. It needs a targeted Terraform apply in both roots before merging
(the PR body lists the commands). The training image stays manual.

**Database migrations** run on every sync from `infra/k8s/platform/db-migrate`. A new migration
goes in `infra/db/migrations` and in `platform/db-migrate/kustomization.yaml` (Kustomize cannot
glob); a new database user goes in `grants.sql` and `09-identity.tf` (`infra/k8s/README.md`,
"Adding things").

**Terraform** (`infra/terraform/envs/staging`, then `envs/staging-bootstrap`) is applied by hand by
the infra owner; CI only checks `fmt` and `validate`.

## Pausing and resuming staging

Staging is paused when nobody is testing, to save cost. Order matters: Argo CD's self-heal puts
replicas back unless its controller is stopped first.

**Pause:**

```bash
# 1. Stop Argo CD reconciling, so nothing is scaled back up
kubectl -n argocd scale statefulset argocd-application-controller --replicas=0
# 2. Hold KEDA at zero (otherwise it scales from the backlog)
for ns in riffle-serving riffle-workers; do
  kubectl -n $ns annotate scaledobject --all autoscaling.keda.sh/paused-replicas=0 --overwrite
done
# 3. Remove intake's HPA (it keeps one pod), then scale workloads to 0
kubectl -n riffle-serving delete hpa intake
for ns in riffle-serving riffle-workers riffle-ml observability keda external-secrets; do
  kubectl -n $ns scale deploy --all --replicas=0
  kubectl -n $ns scale statefulset --all --replicas=0
done
# 4. Suspend the CronJobs
for ns in riffle-ml riffle-workers; do
  for cj in $(kubectl -n $ns get cronjob -o name); do kubectl -n $ns patch $cj -p '{"spec":{"suspend":true}}'; done
done
# 5. Stop Cloud SQL (the instance name is in `gcloud sql instances list`)
gcloud sql instances patch <instance> --activation-policy=NEVER --project riffle-infra-platform
```

Memorystore, Pub/Sub, buckets and the GKE control plane keep running and keep billing. Messages
published while paused wait in their subscriptions, up to the subscription's retention.

**Resume, in this order:**

1. `gcloud sql instances patch <instance> --activation-policy=ALWAYS --project riffle-infra-platform`,
   and wait until `gcloud sql instances describe <instance>` shows `RUNNABLE`.
2. `kubectl -n argocd scale statefulset argocd-application-controller --replicas=1`. Self-heal
   restores replicas, CronJob `suspend` flags and the intake HPA from git.
3. Argo CD does not remove the KEDA annotation. Remove it by hand:
   `for ns in riffle-serving riffle-workers; do kubectl -n $ns annotate scaledobject --all autoscaling.keda.sh/paused-replicas-; done`.
4. If something stays at 0, hard-refresh and sync `riffle-staging-root` in Argo CD, then check
   that the root's sync revision is `main`'s head (runbook "A deploy reverts itself", below).

## Access

Nothing internal has a public address except `/webhook` (GitHub's hook ranges only, Cloud Armor)
and `/app` (the dashboard). Everything else is through `kubectl port-forward`; the commands are in
`infra/terraform/README.md`, "From your laptop":

| To reach | How |
| --- | --- |
| Postgres | `kubectl apply -f infra/k8s/tools/db-proxy.yaml`, port-forward `pod/db-proxy`, log in as yourself with `gcloud sql generate-login-token`; then `SET app.tenant_id = '<installation id>';`. People get `riffle_readonly` only. Delete the pod when done |
| Argo CD | `kubectl -n argocd port-forward svc/argocd-server 8080:443` |
| Grafana | `kubectl -n observability port-forward svc/grafana 3000:80`; dashboards "Riffle: live path" and "Riffle: logs" |
| MLflow | `kubectl -n riffle-ml port-forward svc/mlflow 5000:5000` |
| Secrets | `gcloud secrets versions access latest --secret=riffle-staging-<name>`; `infra/fetch-credentials.sh` writes them all to the gitignored `infra/credentials.local.md` |

Alerts are in Cloud Monitoring (`infra/terraform/modules/monitoring`), not in Grafana.

## Runbooks

Start every investigation from one `delivery_id`: in Grafana Explore with Loki,
`{namespace=~"riffle-.*"} | delivery_id="<id>"` shows every service's lines for that PR. The
dashboard's PR page shows the same lines as "Activity".

### A PR has no score

1. Did GitHub deliver it? The App's "Recent Deliveries" page. A 401 is a wrong webhook secret; a
   403 is Cloud Armor (the caller is not in GitHub's hook ranges); a 503 is Pub/Sub. Redeliver from
   the same page.
2. intake logged `published`? If `ignored`, the event or action is not one intake maps (intake
   README, the event table).
3. pr-miner's `riffle_pr_miner_messages_total{result}`: `skipped_action` (an action not mined),
   `skipped_closed`, `skipped_not_found` (the App lost access), `failed` (GitHub or git unreachable
   three times; redeliver from GitHub), `invalid_output` (a bug: the row broke its contract).
4. scorer logged `scored`? Its `result` names the outcome. No line at all: check its backlog
   (KEDA, Grafana "Riffle: live path") and whether the pod is ready: `/readyz` waits for the first
   model check (`MODEL_FIRST_WAIT_SECONDS`, 300).
5. A message that failed five times is on the dead-letter topic for 7 days (`infra/pubsub/topics.json`).

### PRs are unranked

Read `score_results.unranked_reason` (or the check run's text):

| Reason | Fix |
| --- | --- |
| `model_unavailable` | No `@champion` in MLflow, or MLflow never answered. Check `riffle_scorer_model_info`, the scorer's `model in service` log line, and the MLflow pod |
| `invalid_input` | The row broke `pr_features`, or the pr-miner's MAJOR miner version differs from the model's `miner_version` tag. Deploy a pr-miner whose miner matches the model, or a model trained on that miner |
| `scoring_failed` | Usually Postgres could not be read for history. Check the Cloud SQL Proxy sidecar's logs |
| `plan_limit` | Free plan, sixth enabled repository or later. Expected; set `pro` by hand if intended |
| `repo_disabled` | An admin turned the repo off on the Settings page. Expected |
| `not_outside_contributor` | A bot or a confirmed maintainer. Expected: the model is for outside contributors |

### Every PR is `standard`

Bands start once a repo has `min_scored_prs` (default 20) scores in the same ranking mode in the
last 90 days; a mode change restarts them (scorer README, "Settings"). The backfill's rescore helps
a new repo reach the threshold.

### No check run on GitHub

`riffle_app_github_messages_total{result}`: `rejected` means GitHub refused for good: 403 is a
missing **Checks: Read and write** permission (each installation must accept it), 404 an
uninstalled App, 422 an unknown commit. `retry` with `riffle_app_github_rate_limited_total` rising
is GitHub's rate limit; the installation is paused until the reset.

### "Ask AI" fails

The explainer's answer is shown under the button. `disabled` (503): `LLM_ENABLED` is not `true`
or the provider has no key. `not_opted_in` (403): the installation's "AI summary" is off.
`rate_limited` (429): `LLM_MAX_CALLS_PER_HOUR` per installation per pod. `no_summary` (502): the
LLM timed out, refused, or used a number not in its input, and nothing was stored. The rank is
unaffected in every case (explainer README).

### The dashboard is empty or wrong

The onboarding message says which state the installation is in (`services/app/README.md`,
"Onboarding states"): no `tenants` row means `app-installations` has not seen the
`installation` event (check its subscription's backlog and dead letter). "Sign out and in again"
means GitHub revoked the user's token. A panel saying it cannot read something is a missing App
permission, not an error.

### A deploy reverts itself

`riffle-staging-root` can keep retrying a sync at the revision it started on (for example while a
child Application was Degraded), re-applying old image tags. Compare
`kubectl -n argocd get application riffle-staging-root -o jsonpath='{.status.operationState.operation.sync.revision}'`
with `main`'s head. If it is older and still running, terminate the operation (Argo CD UI,
"Terminate", or set `status.operationState.phase` to `Terminating`) and sync again at `HEAD`. Then
check the live images against `infra/k8s/apps/staging/*.yaml`.

### An Application is OutOfSync, Degraded, or a pod is Pending

See `infra/k8s/README.md`, "Troubleshooting": `SecretSyncedError` is a secret with no value yet or
missing access in `09-identity.tf`; a placeholder `image.tag` leaves a pod unable to start;
`FailedScheduling` and `OOMKilled` are in the Kubernetes events in Grafana "Riffle: logs".

### A training Job never starts

Kueue admits a Job only if the `training` ClusterQueue covers every resource it requests,
including `ephemeral-storage` that Autopilot adds (`infra/k8s/platform/training-queues/queues.yaml`:
16 CPU, 64 Gi memory, 100 Gi ephemeral storage). `kubectl -n riffle-ml get workloads` shows why a
Job waits. `retrain-models` ends in seconds on a day with nothing due; that is not a failure.

### A bad model is serving

`python promote.py --rollback <model> --apply` moves `@champion` back to `@previous`; the scorer
picks it up within `MODEL_CHECK_SECONDS` (60). `promote-models` also rolls back on its own when live
skill drops past the tenant's `auto_rollback` rule (ADR 0037).

## Where each invariant is enforced

The invariants are in the root `README.md` and [`site/content/docs/invariants.md`](../site/content/docs/invariants.md).
Breaking one is a bug even if the tests pass.

| Invariant | Where it is held |
| --- | --- |
| Scoring is idempotent per `delivery_id` | intake claims each delivery in Redis before publishing (`services/intake/internal/dedupe`); `score_results` has `delivery_id` as its key and is append-only for services, and a redelivered message republishes the stored result (`services/scorer/scorer/scoring.py`, `store.py`); the pr-miner republishes a stored message for a known `delivery_id`; app-github keeps one check run per head commit and skips older results; the backfill uses stable `rescan-...` delivery ids |
| One pinned `model_version` per request | `services/scorer/scorer/models.py` swaps a new champion in whole and a request keeps the model it started with; `model_version` (`<model>/<version>/<bundle>`) and `miner_version` are stored with every score; a post-calibration lives inside the bundle (ADR 0037) |
| Scoring is point-in-time | The pr-miner mines the PR at the event's `head_sha` against its fork point (ADR 0010); the scorer's history counts only PRs that closed before this PR opened (`pipelines/training/outcome_features.py`, `build_features`); the miner's labels use only mature windows |
| Tenants get fair shares | `TENANT_MAX_IN_FLIGHT` in the scorer and the pr-miner; ordering keys per PR, repository and installation (intake); app-github pauses only the rate-limited installation; the backfill takes tenants in turn, one repo at a time |
| Training runs under backpressure | Kueue's `training` ClusterQueue bounds every training Job (`infra/k8s/platform/training-queues`); `retrain-models` runs due repos one at a time; the trainer service runs one job at a time and queues the next |
| The system fails open | Unranked results with a reason are stored and published (scorer); intake publishes even when Redis is down; settings and plans fall back to defaults when unreadable; app-github posts a neutral check for unranked PRs; the dashboard lists unranked PRs; the backfill rescores open PRs even when mining failed |
| The explainer is optional; the LLM is never on the scoring path | The scorer never calls the explainer; SHAP reasons are written after the score is stored and published, time-boxed to `EXPLAIN_TIMEOUT_SECONDS` (`scorer/explain.py`); the pr-miner, outcome labeller and backfill never call an LLM (`disabled_sources` always lists `llm`); the explainer runs only on a click |
| Nothing leaves the installation by default | The explainer has three switches, all off by default (replicas, `LLM_ENABLED`, `tenants.ai_review`) and redacts secrets from what it sends; the pr-miner publishes only the row, never a diff; the score log is encrypted per tenant; reasons are shown only on the dashboard, never on GitHub (ADR 0020) |
| Riffle never merges, auto-approves or hides a PR | app-github's conclusion is always `neutral`; every dashboard query runs in a read-only transaction and no page offers such an action; a disabled or over-plan repository is still scored and listed, unranked |

## Conventions

- Branch names `<prefix>/<kebab-description>` (ADR 0003, checked by CI); squash merges; rebase on
  `main`. Every change goes through a PR.
- A decision gets an ADR written to [`docs/adr/PROMPT.md`](adr/PROMPT.md): next free number,
  British spelling, plain language, no invented facts.
- Contract changes: schema, `contracts/REFERENCE.md` (`python contracts/gen_reference.py`), a row
  in [`docs/contracts.md`](contracts.md) and an `x-riffle-version` bump in the same PR.
- Every directory's `README.md` says what belongs there; read it before adding code. When an
  invariant, contract or architecture fact changes, update the README and the site docs
  (`site/content/docs/`) together.
- CI (`.github/workflows/ci.yml`) has one job per area; the commands to run each locally are in
  the repository's `CLAUDE.md`. Only `build` (the site) and `branch-name` are required checks.
