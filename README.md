<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/logo-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/logo-light.svg">
  <img src=".github/assets/logo-light.svg" alt="Riffle" width="300">
</picture>

### Every repo breaks differently.

</div>

Riffle is a self-hosted GitHub App that orders a team's pull request queue by risk. When a PR opens it is scored
by a model learned from real outcomes (reverts, post-merge CI failures, hotfixes) and placed in one of three bands,
`review_first`, `standard` or `senior_recommended`, with the reasons behind the score. One global model serves every
repository from its first PR; a per-repo model takes over once a repository has enough history of its own.
Riffle reorders the queue. It never merges, approves or hides a PR.

## How it works

```mermaid
flowchart LR
  GH[GitHub webhooks] --> intake
  intake -->|pr-events| pr-miner
  pr-miner -->|pr-features| scorer
  scorer -->|score-results| app-github
  app-github -->|check run| GH
  scorer -.->|optional| explainer
  scorer -->|score-log| scorelog-writer
  intake -->|installation and outcome events| app
  intake -->|outcome-events| outcome-labeler
  outcome-labeler --> DB[(Postgres)]
  trainer --> MLflow[(MLflow)]
  MLflow --> scorer
  app[app: dashboard] --> DB
```

- **intake** (Go) verifies, dedupes and publishes GitHub webhooks to Pub/Sub.
- **pr-miner** turns a PR event into the model's feature row.
- **scorer** scores the row with the registered model and stores the result; on any failure the PR is shown unranked.
- **app-github** publishes the band as a neutral GitHub check run.
- **explainer** (optional) writes an LLM summary of the reasons. It is never on the scoring path.
- **outcome-labeler** turns merges, reverts and CI results into training labels.
- **trainer** trains per-repo models; the global model is trained from the mined dataset and promoted by the gates.
- **scorelog-writer** keeps an encrypted Parquet log of every score per tenant and day.
- **app** is the dashboard and the installation worker.

## Repository layout

```
contracts/   JSON Schemas for every message and table; the source of truth between services
fixtures/    example webhooks, feature rows and riffle.yml files used by tests and make replay
infra/       Terraform (GCP), Argo CD manifests, migrations, Pub/Sub topology, Docker images, the local stack
pipelines/   offline work: the repo miner, corpus load, model training, gates and promotion
services/    the deployable services, one README each
```

## Quickstart (local)

Needs Docker with Compose, Go 1.27, Python 3.12 (or [uv](https://docs.astral.sh/uv/), which fetches it) and Bun 1.3.
Terraform is only needed for `make lint`.

```bash
make bootstrap   # one virtualenv per suite under .venv/, bun install, go mod download, .env from .env.example
make up          # Postgres (migrated), Redis, the Pub/Sub emulator, intake and the scorer; MLFLOW=1 adds a registry
make seed        # a fixture tenant with repos, settings, mined PRs and a few scores
make test        # every CI test suite, against a throwaway Postgres
```

`make replay` sends a fixture through the stack (`FIXTURE=fixtures/webhooks/pull_request.opened.json` for a signed
webhook into intake). There is no model locally, so every PR is stored unranked (`model_unavailable`). `make help`
lists every target; [`infra/docker/local/README.md`](infra/docker/local/README.md) says how to run the other services
on the host.

## Deploy your own

Riffle runs on Google Cloud (GKE Autopilot, Cloud SQL, Memorystore, Pub/Sub, GCS, KMS) and is deployed by Argo CD
from your fork. [`infra/README.md`](infra/README.md) has every command; in short:

1. **GitHub App.** Create one (Settings > Developer settings > GitHub Apps). Repository permissions: Pull requests,
   Contents, Commit statuses and Metadata read; Checks read and write. Organisation permission: Members read.
   Events: Pull request, Push, Check suite, Installation, Installation repositories. Turn on "Expire user
   authorization tokens". The webhook URL, callback URL (`<APP_BASE_URL>/auth/callback`) and setup URL
   (`<APP_BASE_URL>/setup`) are filled in after step 2.
2. **Platform.** Create a Terraform state bucket, then `terraform apply` in
   [`infra/terraform/envs/platform`](infra/terraform/envs/platform) with your `terraform.tfvars`.
3. **Secrets.** Add the values Terraform cannot generate to Secret Manager: `riffle-<env>-github-app-private-key`,
   `riffle-<env>-github-app-client-secret` and `riffle-<env>-llm-api-key` (any text if the explainer stays off).
   The webhook secret is generated: `riffle-<env>-github-webhook-secret`.
4. **Images.** Set the repository variables `GCP_WORKLOAD_IDENTITY_PROVIDER`, `GCP_CI_IMAGES_SERVICE_ACCOUNT` and
   `GCP_IMAGE_REGISTRY` from `terraform output`, then run the `images` workflow. Its summary gives the tag.
5. **Manifests.** `cp infra/config.env.example infra/config.env`, fill it in (including `IMAGE_TAG`), run
   `infra/configure.sh` and push the result to your fork.
6. **Argo CD.** `terraform apply` in [`infra/terraform/envs/bootstrap`](infra/terraform/envs/bootstrap) installs
   Argo CD and its root Application, which syncs `infra/k8s/apps`.
7. **First model.** Until a model is registered as `riffle-outcome-setup-g@champion`, every PR is shown unranked.
   Either upload the mined dataset as a data release and unsuspend the `global-training` CronJob
   (`infra/k8s/platform/training/global-training.yaml`), or train and register a model by hand as described in
   [`services/scorer/README.md`](services/scorer/README.md).

## Configuration

Each service reads its settings from the environment; its README lists them all
([`services/README.md`](services/README.md) links every one). [`.env.example`](.env.example) holds local values for
the whole stack, and [`infra/config.env.example`](infra/config.env.example) the values for a cluster. Per
organisation and repository behaviour is set in a `riffle.yml`, defined by
[`contracts/org_config.schema.json`](contracts/org_config.schema.json) (examples in `fixtures/config/`).

## Invariants

Breaking one of these is a bug, even if the tests pass.

- Scoring is idempotent per `delivery_id`.
- One pinned `model_version` per request.
- Scoring is point-in-time: features and history use only what was known when the PR opened.
- Tenants get fair shares; one busy repository cannot starve the rest.
- Training runs under backpressure: a bounded pool; excess requests queue.
- The system fails open: if scoring fails, the PR is still shown, unranked.
- The LLM is never on the scoring or correctness path.
- Nothing leaves the installation by default.
- Riffle never merges, auto-approves or hides a PR.

## License

[Apache 2.0](LICENSE).
