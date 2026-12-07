Riffle is self-hosted: it runs in your own Google Cloud project, and code,
diffs and author identities by default never leave it. The one exception is
the opt-in AI summary, which sends the pull request's title and a capped,
redacted diff to the LLM provider you configure. Outcome sharing is off by
default.

## Installing

The setup wizard (`./setup.sh`, or `make setup`) is the way to install; see
[Quickstart](/docs/getting-started/quickstart). It drives the same steps you
can run by hand, which `infra/README.md` documents one by one:

| Step | What | Where |
| --- | --- | --- |
| 1 | A Terraform state bucket | `gcloud storage buckets create` |
| 2 | The cloud platform | `infra/terraform/envs/platform`, from `terraform.tfvars.example` and `backend.hcl.example` |
| 3 | The secrets Terraform cannot make: the App's private key and client secret, and the LLM key | Secret Manager, `riffle-<env>-*` |
| 4 | The images, built at one commit | The `images` workflow, with the repository variables `GCP_WORKLOAD_IDENTITY_PROVIDER`, `GCP_CI_IMAGES_SERVICE_ACCOUNT` and `GCP_IMAGE_REGISTRY` |
| 5 | Your values filled into the manifests | `infra/config.env` (from `config.env.example`) and `infra/configure.sh` |
| 6 | Argo CD and its root Application | `infra/terraform/envs/bootstrap` |
| 7 | A model: register `riffle-outcome-setup-g@champion`, or upload the mined dataset and unsuspend `global-training` (the wizard does this when given a dataset); until then every pull request is unranked (`model_unavailable`) | MLflow, or `infra/k8s/platform/training/global-training.yaml` |

Argo CD then deploys everything in the cluster from `infra/k8s/apps` in your
fork, one Application per component, in sync waves. To deploy a new build,
set `IMAGE_TAG` in `infra/config.env` to the tag the images workflow
printed, run `infra/configure.sh` again, and push.

## What runs

| Layer | Components |
| --- | --- |
| Services | `intake`, `pr-miner`, `scorer`, `scorelog-writer`, `outcome-labeler`, `app-github`, the dashboard and installation worker, and optionally the `explainer` |
| Scheduled work | The history backfill, model health, promotion and retraining (see [Model lifecycle](/docs/architecture/model-lifecycle)) |
| Cluster | GKE Autopilot, one region, private nodes |
| State | Cloud SQL Postgres (private address only), Memorystore Redis, Cloud Storage buckets |
| Messaging | Pub/Sub, with a dead-letter topic per subscription |
| Keys | Cloud KMS for each tenant's data key; Secret Manager for credentials |
| Models | MLflow, with training bounded by Kueue |
| Workflows | Argo Workflows, for per-tenant templates such as `tenant-backfill` |
| Autoscaling | KEDA on each queue's backlog; a CPU autoscaler for intake |
| Observability | Loki, Grafana, Alloy and Tempo in the cluster; alerts in Cloud Monitoring |

Only two addresses are public: the webhook endpoint, which accepts only
GitHub's hook addresses, and the dashboard under `/app`. With the optional
Identity-Aware Proxy (`IAP_ENABLED=true`), `/grafana` and `/argocd` are also
served, behind Google sign-in. Everything else is reached with
`kubectl port-forward`.

Services log in to the database and the cloud as their own Google service
accounts, with no passwords or key files. People get a read-only database
role that is still bound by row-level security.

## Configuration values

`infra/config.env` holds what the manifests need; none of it is secret.

| Setting | Meaning |
| --- | --- |
| `REPO_URL` | The Git URL Argo CD deploys from (your fork) |
| `GCP_PROJECT`, `GCP_REGION`, `ENVIRONMENT` | As in `terraform.tfvars`; resources are named `riffle-<ENVIRONMENT>-*` |
| `IMAGE_REGISTRY` | Optional; defaults to the registry Terraform made |
| `IMAGE_TAG` | The images workflow's tag, `sha-<12 characters>` |
| `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_CLIENT_ID` | From the GitHub App's settings page |
| `APP_BASE_URL` | Public URL of the dashboard |
| `LLM_ENABLED`, `LLM_PROVIDER`, `LLM_MODEL`, `LLM_BASE_URL`, `LLM_FALLBACK_MODELS` | The optional explainer |

## Data you keep

| Setting | Default | What it controls |
| --- | --- | --- |
| `organization.outcome_sharing.enabled` | `false` | Whether anonymised outcomes improve the global model |
| `organization.data_retention.store_diffs` | `false` | Whether full diffs are stored after features are computed |
| `organization.data_retention.retention_days` | `365` | How long stored data is kept |

These three settings are declared in the schema, but no service reads them yet: diffs are never stored, and no job deletes data by age. See [Data handling](/docs/security/data-handling).

Credentials appear in configuration only as secret references, never as
values.

## Running without an LLM

The explainer is optional and off by default. Without it, every ranked pull
request still has its reasons from the scorer, and ranking is unaffected: the
LLM is never on the correctness path. The secret `riffle-<env>-llm-api-key` must
still exist; any text will do. See
[LLM providers](/docs/integrations/llm-providers).
