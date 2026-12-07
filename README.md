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
repository from its first PR; a per-repository model takes over once a repository has enough history of its own.
Riffle reorders the queue. It never merges, approves or hides a PR.

## Key features

- **Learned risk, not rules.** Scores come from a model trained on what actually went wrong after merge, with the
  reasons shown next to each score.
- **Works from day one.** A global model ranks a new repository's first PR; a model of the repository's own takes
  over once it has the history, promoted only when it beats the current one.
- **A neutral check run.** The band appears on the PR as a GitHub check that never blocks a merge.
- **Fails open.** If scoring fails, the PR is still shown, unranked.
- **Yours to run.** Everything runs in your own Google Cloud project, deployed by Argo CD from your fork. Nothing
  leaves the installation by default.
- **Optional AI summary.** An LLM can write a plain-language summary of the reasons. It is off by default and never
  on the scoring path.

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
  intake -->|installation events| app
  intake -->|outcome-events| outcome-labeler
  outcome-labeler --> DB[(Postgres)]
  app --> DB
  trainer --> MLflow[(MLflow)]
  MLflow --> scorer
```

- **intake** (Go) verifies, dedupes and publishes GitHub webhooks to Pub/Sub.
- **pr-miner** turns a PR event into the model's feature row.
- **scorer** scores the row with the registered model and stores the result; on any failure the PR is shown unranked.
- **app-github** publishes the band as a neutral GitHub check run.
- **explainer** (optional) writes an LLM summary of the reasons.
- **outcome-labeler** turns merges, reverts and CI results into training labels.
- **trainer** trains per-repository models; the global model is trained from the mined dataset and promoted by the
  gates.
- **scorelog-writer** keeps an encrypted Parquet log of every score per tenant and day.
- **app** is the dashboard and the installation worker.

## Quick start: your own cloud

Fork this repository on GitHub (Argo CD deploys from your fork), then:

```bash
git clone https://github.com/<you>/riffle.git && cd riffle
make setup                  # opens the wizard: pick "Deploy to Google Cloud"
# or straight to the cloud flow:
./setup.sh cloud            # same as: make setup ARGS="cloud"
```

<p align="center"><img src=".github/assets/setup-wizard.png" alt="The Riffle setup wizard" width="820"></p>

The setup checks your tools and Google Cloud sign-in, then asks for:

- the GCP project (it must exist with billing on), region and environment (`prod` or `staging`);
- the Terraform state bucket (created with versioning if missing);
- your fork (read from `git remote`), and an optional hostname for the dashboard (otherwise the load balancer's IP);
- whether to turn on the optional AI summary, and with which provider;
- how to make the GitHub App: created for you from a manifest (one click in your browser), or an App you already
  have.

It then enables the Google Cloud APIs, applies the platform with Terraform (showing a summary of the plan before
applying), creates the GitHub App and points its webhook at your load balancer, puts the secrets into Secret
Manager, sets your fork's repository variables and builds the images, configures the Kubernetes manifests and pushes
them to your fork, installs Argo CD, and waits until every application is synced and healthy. Expect about an hour,
most of it Terraform and the image build. Every step is logged to `.riffle/logs/` and a rerun resumes where the last
one stopped.

```bash
./setup.sh status                    # what is done, your answers (secrets hidden), the cluster's applications
./setup.sh cloud --from images       # rerun from one step onwards
./setup.sh cloud --dry-run           # print every command, change nothing
./setup.sh cloud --answers my.env    # unattended; see infra/setup/answers.example.env
./setup.sh --help                    # every mode and flag
```

`make setup ARGS="..."` passes the same arguments, e.g. `make setup ARGS="cloud --dry-run"`. When it finishes, install the App on the repositories to rank (the summary gives
the link) and register a first model (see [Model training](#model-training)).

## Quick start: local trial

```bash
./setup.sh local            # same as: make setup ARGS="local"
```

This checks the tools, writes `.env` with random local secrets, then runs `make bootstrap` (dependencies),
`make up` (Postgres, Redis, the Pub/Sub emulator, intake and the scorer in Docker) and `make seed` (a fixture
tenant). `make replay` sends a fixture PR through the stack; there is no model locally, so it is stored unranked.
`make help` lists every target and [`infra/docker/local/README.md`](infra/docker/local/README.md) says how to run the
other services on the host.

## Commands

Run from the repository root. `make help` prints this list.

| Command | What it does |
|---|---|
| `make setup` | Opens the setup wizard (welcome menu: cloud, local, status, teardown) |
| `make setup ARGS="cloud"` | Deploys to your GCP project (same as `./setup.sh cloud`) |
| `make setup ARGS="cloud --dry-run"` | Prints every command the cloud setup would run; changes nothing |
| `make setup ARGS="cloud --from images"` | Reruns the setup from one step onwards |
| `make setup ARGS="status"` | Shows finished steps, saved answers (secrets hidden) and the cluster's applications |
| `make setup ARGS="local"` | Local trial: `.env`, then `make bootstrap up seed` |
| `make bootstrap` | Installs every suite's dependencies (Python virtualenvs, Bun, Go modules) |
| `make up` / `make down` | Starts / stops the local stack: Postgres, Redis, the Pub/Sub emulator, intake, scorer (`MLFLOW=1` adds a model registry) |
| `make infra-up` | Starts only Postgres, Redis and the Pub/Sub emulator |
| `make reset` | Stops the local stack and deletes its volumes |
| `make ps` / `make logs` | Shows the stack / follows its logs (`SERVICE=scorer` for one) |
| `make seed` | Loads the fixture tenant |
| `make replay` | Sends a fixture through the stack (`FIXTURE=fixtures/webhooks/<event>.<action>.json`) |
| `make train` | Trains the outcome model in the training image (`RIFFLE_DATA=/path/to/dataset_merged.parquet`, `RIFFLE_FAST=1` for a quick run) |
| `make test` | Every CI test suite, with a throwaway Postgres (`make test-scorer` and so on for one) |
| `make lint` | Every non-test CI check: REFERENCE.md, gofmt and go vet, terraform fmt and validate, branch name |
| `make build` / `make build-site` | Builds the dashboard / the docs site |

## Requirements

**Cloud:** a Google Cloud project with billing, and an account that owns it. On your machine: `git`, `gcloud` with
`gke-gcloud-auth-plugin`, `terraform` 1.9 or later, `kubectl` and Go 1.22 or later (`./setup.sh` builds the setup
wizard, `tools/setup`, on first run). The GitHub CLI `gh` is
optional: with it the setup sets the repository variables and runs the image build for you; without it, it tells
you what to click. Linux and macOS are supported.

**Local:** Docker with Compose (or Podman with `podman compose`), Go 1.21 or later (it fetches the toolchain the
code needs), Python 3.12 or [uv](https://docs.astral.sh/uv/) (which fetches it), Bun 1.3, `make` and `openssl`.

## Configuration

- [`infra/README.md`](infra/README.md): the platform, every deployment step done by hand, and `infra/config.env`, the
  values filled into the Kubernetes manifests by `infra/configure.sh`.
- [`services/README.md`](services/README.md): one README per service with every setting it reads.
- [`.env.example`](.env.example): local values for the whole stack.
- Per organisation and repository behaviour is set in a `riffle.yml`, defined by
  [`contracts/org_config.schema.json`](contracts/org_config.schema.json); examples are in `fixtures/config/`.
  Installations also choose settings on the dashboard.

## Operations

### Upgrades

Pull the new version into your fork, run the `images` workflow (Actions > images > Run workflow, or let the setup do
it with `./setup.sh cloud --from images`), and deploy its tag: the setup writes `IMAGE_TAG` into `infra/config.env`,
runs `infra/configure.sh` and pushes the manifests; Argo CD rolls the services. Done by hand, set `IMAGE_TAG` in
`infra/config.env`, run `infra/configure.sh`, commit and push. Database migrations run on every sync.

### Model training

Until a model is registered as `riffle-outcome-setup-g@champion` in MLflow, every PR is shown unranked
(`model_unavailable`). Two ways to get the first one:

- copy the mined dataset to `gs://<project>-<env>-snapshots/releases/dataset_merged.parquet` and set
  `suspend: false` in [`infra/k8s/platform/training/global-training.yaml`](infra/k8s/platform/training/global-training.yaml)
  for the weekly training run; or
- train with `make train RIFFLE_DATA=<dataset_merged.parquet>` and register the model by hand as described in
  [`services/scorer/README.md`](services/scorer/README.md).

The dataset comes from the repo miner ([`pipelines/ingestion/repo_miner`](pipelines/ingestion/repo_miner)), which
mines public repositories you list. After that, the cluster checks model health daily, promotes a new version to
`@champion` only when it passes the gates, and trains per-repository models once a repository has enough history
([`pipelines/training`](pipelines/training)).

### Backups

Cloud SQL takes a daily backup (seven kept) with point-in-time recovery; with deletion protection on (the default
for `prod`), backups are kept even if the instance is deleted. Restore with `gcloud sql backups list` and
`gcloud sql backups restore`, or clone to a point in time from the Cloud SQL console. Buckets keep their objects on
`terraform destroy` when protection is on.

### Teardown

`./setup.sh destroy` prints the teardown commands in order (it runs nothing): stop Argo CD, delete the Gateway so
GKE removes its load balancer, `terraform destroy` the Argo CD root and then the platform (turning deletion
protection off first if it is on), and finally the state bucket and the GitHub App.

## Security and privacy

- **Nothing leaves the installation by default.** Code, scores and logs stay in your project. The only outbound
  traffic is to the GitHub API, from one egress IP.
- **External enrichment is opt-in per account.** An owner may turn it on (Settings > External enrichment): then
  each in-scope PR's diff (secrets redacted) goes to Riffle's hosted LLM on Gonka or to the account's own
  OpenAI-compatible endpoint, and its dependency changes to OSV.dev. Off, PRs are scored by a model trained on
  git-only inputs. A failed call never holds a PR back. An own endpoint's key is stored KMS-encrypted.
- **The LLM is optional** and off by default. When on, it receives the PR's diff and its reasons; choose a provider
  you trust (some free providers log prompts). It is never on the scoring path.
- **Secrets live in Secret Manager**, read by External Secrets; the webhook secret is generated by Terraform. The
  setup passes secrets to `gcloud` and GitHub through private temporary files, never on the command line or in its
  output. Its answers file `.riffle/setup.env` (mode 0600, gitignored) does hold secrets: keep it private, or delete
  it once the installation is done.
- **GitHub Actions use keyless login** (Workload Identity Federation) trusted only for your fork.
- **Tenant data is isolated** with row-level security in Postgres, and each tenant's score log is encrypted with its
  own data key.
- **Miner output is local.** The repo miner writes to your machine; it uploads nothing unless you choose to.
- Riffle never merges, approves or hides a PR, and its check run is neutral.

## Invariants

Breaking one of these is a bug, even if the tests pass.

- Scoring is idempotent per `delivery_id`.
- One pinned `model_version` per request.
- Scoring is point-in-time: features and history use only what was known when the PR opened.
- Tenants get fair shares; one busy repository cannot starve the rest.
- Training runs under backpressure: a bounded pool; excess requests queue.
- The system fails open: if scoring fails, the PR is still shown, unranked.
- The LLM is never on the correctness path: a missing or failed answer never blocks scoring (the git-only model
  scores that PR), and with enrichment off it is not called at all.
- Nothing leaves the installation by default.
- Riffle never merges, auto-approves or hides a PR.

## Repository layout

```
setup.sh     the guided install (cloud or local); helpers in infra/setup/
contracts/   JSON Schemas for every message and table; the source of truth between services
fixtures/    example webhooks, feature rows and riffle.yml files used by tests and make replay
infra/       Terraform (GCP), Argo CD manifests, migrations, Pub/Sub topology, Docker images, the local stack
pipelines/   offline work: the repo miner, corpus load, model training, gates and promotion
services/    the deployable services, one README each
```

## Documentation

Each directory's README is the reference for what it holds. The documentation site (quickstart, self-hosting, model, operations) is built from `site/` and published at https://rifffle.vercel.app/docs.

## License

[Apache 2.0](LICENSE).
