Riffle is self-hosted: it runs in your infrastructure, and code, diffs and
author identities never leave it. Outcome sharing is off by default.

Today one environment exists, `staging`, on Google Cloud. Terraform
(`infra/terraform`) creates the cloud resources, and Argo CD deploys what runs
in the cluster from `infra/k8s` on every merge to `main`. A local Docker
Compose stack for the services, and a production environment, are not built
yet. How to deploy, pause and operate it is in the
[handbook](https://github.com/ru-dr/riffle/blob/main/docs/handbook.md).

## What runs

| Layer | Components |
| --- | --- |
| Services | `intake`, `pr-miner`, `scorer`, `scorelog-writer`, `outcome-labeler`, `app-github`, the dashboard and installation worker, and optionally the `explainer` |
| Cluster | GKE Autopilot, one region, private nodes |
| State | Cloud SQL Postgres 17 (private address only), Memorystore Redis, Cloud Storage buckets |
| Messaging | Pub/Sub, with a dead-letter topic per subscription |
| Keys | Cloud KMS for each tenant's data key; Secret Manager for credentials |
| Models | MLflow, with scheduled health checks, promotion and retraining under Kueue |
| Autoscaling | KEDA on each queue's backlog; a CPU autoscaler for intake |
| Observability | Loki, Grafana, Alloy and Tempo in the cluster; alerts in Cloud Monitoring |

Only two addresses are public: the webhook endpoint, which accepts only
GitHub's hook addresses, and the dashboard under `/app`. Everything else is
reached with `kubectl port-forward`.

Services log in to the database and the cloud as their own Google service
accounts, with no passwords or key files. People get a read-only database
role that is still bound by row-level security.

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
LLM is never on the correctness path. See [LLM providers](/docs/integrations/llm-providers).
