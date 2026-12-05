# infra

Everything needed to run Riffle on your own Google Cloud project.

| Directory | What it is |
| --- | --- |
| `terraform/envs/platform` | The GCP platform: network, GKE Autopilot, Cloud SQL, Memorystore, Pub/Sub, buckets, KMS, Secret Manager, Artifact Registry, GitHub OIDC, Cloud Armor, monitoring |
| `terraform/envs/bootstrap` | Inside the new cluster: namespaces, the `riffle-platform-settings` ConfigMap (Terraform outputs), Argo CD and its root Application |
| `terraform/modules` | The modules both roots use |
| `k8s/apps` | One Argo CD Application per component (app of apps), ordered by sync wave |
| `k8s/platform`, `k8s/charts` | What those Applications deploy; `riffle-service` is the shared chart of every service |
| `k8s/tools/db-proxy.yaml` | On-demand Cloud SQL Proxy pod for people (`kubectl apply` it, port-forward 5432, delete it when done) |
| `db/migrations` | Postgres schema (dbmate), applied by the `db-migrate` Job on every sync |
| `pubsub/topics.json` | Every topic and subscription; Terraform and the local emulator read it |
| `docker/local` | The Compose stack behind `make up` |
| `docker/outcome-training`, `docker/outcome-trainer` | Training images |
| `configure.sh`, `config.env.example` | Fill your values into `k8s/` |

## Deploy your own

### Prerequisites

- A GCP project with billing, and `gcloud` signed in as an owner.
- `terraform` >= 1.9, `kubectl`, `gcloud components install gke-gcloud-auth-plugin`.
- A fork of this repository (Argo CD deploys from it; public, or add repo credentials to Argo CD).
- A GitHub App (Settings > Developer settings > GitHub Apps). Permissions: Pull requests,
  Contents, Commit statuses and Metadata read; Checks read and write; organisation Members read. Events: Pull request, Push, Check suite, Installation, Installation
  repositories. The webhook URL and secret come after step 2.

### 1. State bucket

```bash
gcloud storage buckets create gs://<your-state-bucket> --project <project> --location <region> \
  --uniform-bucket-level-access --public-access-prevention
gcloud storage buckets update gs://<your-state-bucket> --versioning
```

### 2. Platform

```bash
cd infra/terraform/envs/platform
cp backend.hcl.example backend.hcl            # set bucket
cp terraform.tfvars.example terraform.tfvars  # project_id, region, environment, github_repository, state_bucket
terraform init -backend-config=backend.hcl
terraform apply
```

Then, from `terraform output`:

- GitHub repository variables (Settings > Secrets and variables > Actions > Variables) for
  `.github/workflows/images.yml`: `GCP_WORKLOAD_IDENTITY_PROVIDER` and `GCP_CI_IMAGES_SERVICE_ACCOUNT`
  (`github_actions`), `GCP_IMAGE_REGISTRY` (`image_registry`).
- GitHub App webhook URL: `<public_url>/webhook` (`http://<ingress_ip>/webhook`, or `https://<domain>/webhook` with
  [HTTPS](#https)). Its secret:
  `gcloud secrets versions access latest --secret=riffle-<env>-github-webhook-secret`.

Fill the secrets Terraform cannot make (`secrets_to_fill_by_hand`):

```bash
gcloud secrets versions add riffle-<env>-github-app-private-key --data-file=app.private-key.pem
printf '%s' '<client secret>' | gcloud secrets versions add riffle-<env>-github-app-client-secret --data-file=-
printf '%s' '<LLM key, or any text if unused>' | gcloud secrets versions add riffle-<env>-llm-api-key --data-file=-
```

The External Secrets of the services stay unsynced until these exist.

### 3. Images

Run the `images` workflow on `main` by hand (Actions > images > Run workflow) so every image is built at one
commit. Its summary gives the tag, `sha-<12 characters>`.

### 4. Configure the manifests

```bash
cp infra/config.env.example infra/config.env   # fill it in; values must match terraform.tfvars
infra/configure.sh
git commit -am "infra: configure" && git push   # Argo CD reads the manifests from your fork
```

`configure.sh` replaces the `__PLACEHOLDER__` values in `k8s/` once. To deploy a new build later, set `IMAGE_TAG`
and run it again: it rewrites every image tag. `infra/configure.sh --check` lists placeholders still unset.

| Setting | Meaning |
| --- | --- |
| `REPO_URL` | Git URL Argo CD deploys from (your fork) |
| `GCP_PROJECT`, `GCP_REGION`, `ENVIRONMENT` | As in `terraform.tfvars`; names are `riffle-<ENVIRONMENT>-*` |
| `IMAGE_REGISTRY` | Optional; default `<region>-docker.pkg.dev/<project>/riffle-<env>` (output `image_registry`) |
| `IMAGE_TAG` | The images workflow's tag |
| `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_CLIENT_ID` | From the GitHub App's settings page; not secret |
| `PUBLIC_DOMAIN`, `CERTMAP_NAME` | Optional [HTTPS](#https); empty `PUBLIC_DOMAIN` means HTTP only on the IP. `CERTMAP_NAME` defaults to `riffle-<env>-certmap` (output `certificate_map`) |
| `APP_BASE_URL` | Public URL of the dashboard, `<public_url>/app`: `http://<ingress_ip>/app` without a domain, `https://<domain>/app` with one (the default when `PUBLIC_DOMAIN` is set). Set the App's callback URL to `<APP_BASE_URL>/auth/callback` and setup URL to `<APP_BASE_URL>/setup` |
| `LLM_ENABLED`, `LLM_PROVIDER`, `LLM_MODEL`, `LLM_BASE_URL`, `LLM_FALLBACK_MODELS` | Optional explainer (see below) |

### HTTPS

Without a domain the Gateway serves plain HTTP on the ingress IP. With one:

1. Set `domain = "riffle.example.com"` in `terraform.tfvars` and `terraform apply`. This makes a Google-managed
   certificate (Certificate Manager, load-balancer authorization, so no DNS API access is needed) and a
   certificate map (output `certificate_map`).
2. Point an `A` record for the domain at output `ingress_ip`.
3. Set `PUBLIC_DOMAIN` (and `APP_BASE_URL=https://<domain>/app`, or leave it empty for that default) in
   `infra/config.env` and run `infra/configure.sh`. It includes `k8s/platform/gateway/tls`: an HTTPS listener on
   443 using the map (annotation `networking.gke.io/certmap`) and a 301 redirect from HTTP to HTTPS.
   `APP_BASE_URL` is a placeholder replaced once: if it was already filled with the HTTP URL, restore the files
   that hold it (`git checkout` them) before re-running.
4. Change the GitHub App's webhook, callback and setup URLs to `https://<domain>/...`. GitHub does not follow the
   redirect for webhooks.

The certificate provisions in about 15 to 60 minutes after the A record resolves to the IP; until then HTTPS fails
the TLS handshake. `gcloud certificate-manager certificates describe riffle-<env>-public` shows its state.

### 5. Argo CD

```bash
cd infra/terraform/envs/bootstrap
cp backend.hcl.example backend.hcl            # same bucket
cp terraform.tfvars.example terraform.tfvars  # cluster_name = riffle-<env>, git_repo_url = your fork
terraform init -backend-config=backend.hcl
terraform apply
```

Argo CD then syncs `infra/k8s/apps` from `main` of your fork. Its UI:
`kubectl -n argocd port-forward svc/argocd-server 8080:443` (user `admin`, password in the
`argocd-initial-admin-secret` Secret). Cluster credentials:
`gcloud container clusters get-credentials riffle-<env> --region <region> --dns-endpoint`.

### 6. A model

The scorer serves `riffle-outcome-setup-g@champion` from MLflow; until one is registered every PR is shown
unranked (`model_unavailable`). Either register a model by hand (see `services/scorer/README.md`), or copy the
mined dataset to `gs://<project>-<env>-snapshots/releases/dataset_merged.parquet` and set `suspend: false` in
`k8s/platform/training/global-training.yaml` for the weekly training run.

## Optional explainer (AI summary)

The explainer never sits on the scoring path. To turn it on, set `LLM_ENABLED=true` in `config.env` and put the
provider's key in `riffle-<env>-llm-api-key` (mapped to both `ANTHROPIC_API_KEY` and `LLM_API_KEY`):

- Claude: `LLM_PROVIDER=anthropic`, `LLM_MODEL=claude-sonnet-5-5`, `LLM_BASE_URL` empty.
- Any OpenAI-compatible API (for example the Gonka broker, `https://proxy.gonkabroker.com/v1`):
  `LLM_PROVIDER=openai_compatible`, `LLM_BASE_URL`, `LLM_MODEL`, optional `LLM_FALLBACK_MODELS` (comma-separated).
  Free providers may log prompts, which contain the PR's diff.

Each installation must also opt in on the dashboard's Settings page.

## Operations

- Grafana: `kubectl -n observability port-forward svc/grafana 3000:80`, user `admin`, password in
  `riffle-<env>-grafana-admin`.
- A new migration goes in `db/migrations` and in the file list of `k8s/platform/db-migrate/kustomization.yaml`.
- A new service with a database login needs `database = true` in `terraform/envs/platform/09-identity.tf` and a
  grant in `k8s/platform/db-migrate/grants.sql`.
- Checks: `terraform -chdir=infra/terraform fmt -check -recursive`; per root
  `terraform init -backend=false && terraform validate`; `kubectl kustomize --load-restrictor LoadRestrictionsNone`
  on each `k8s/platform/*` folder.
