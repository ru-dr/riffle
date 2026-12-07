Riffle installs with one command. The setup wizard asks a few questions,
creates what is missing, and leaves you with a running installation and a
GitHub App pointing at it.

## Install

From a clone of your fork of the repository:

```bash
git clone https://github.com/<you>/riffle.git && cd riffle
./setup.sh            # or: make setup
```

The wizard is an interactive terminal program. In order, it:

1. Checks the prerequisites on your machine.
2. Asks for the Google Cloud project, region and environment name, the
   Terraform state bucket, your fork, the dashboard's public URL, and whether
   to turn on the optional LLM summary.
3. Creates the GitHub App for you through GitHub's manifest flow, or takes the
   keys of an App you made by hand.
4. Writes the Terraform variables, the backend settings and
   `infra/config.env`.
5. Runs Terraform for the platform and the cluster bootstrap, fills Secret
   Manager, runs `infra/configure.sh`, and sets the repository variables the
   image workflow needs.
6. Builds the images, applies the Argo CD root Application, and checks that
   the services are healthy.

It is resumable: run it again after an interruption and it continues where
it stopped.

| Option | What it does |
| --- | --- |
| `./setup.sh local` | A local trial on your machine, no cloud account needed |
| `--dry-run` | Shows every step and command without changing anything |
| `--answers FILE` | Takes the answers from a file instead of asking, for repeatable installs |

Every step the wizard runs can also be done by hand; `infra/README.md` lists
each command. What gets deployed is described on
[Self-hosting](/docs/operations/self-hosting).

## The first model

Until a model is registered as `riffle-outcome-setup-g@champion`, every pull
request is shown unranked with `model_unavailable`: the queue still works,
in arrival order. Either copy the mined data release to
`gs://<project>-<env>-snapshots/releases/dataset_merged.parquet` and
unsuspend the weekly `global-training` CronJob, or register a model by hand
as `services/scorer/README.md` describes.

The wizard does the first for you: give it the dataset when it asks for one
(`DATASET_FILE` in an answers file). It uploads the file, trains the global
model right away (about an hour), promotes it to `@champion` and turns on
the weekly retraining.

## Develop locally

To work on Riffle itself rather than run it, the repository has a local
stack:

| Tool | Version |
| --- | --- |
| Docker | with Compose |
| Go | 1.27 |
| Python | 3.12, or [uv](https://docs.astral.sh/uv/), which fetches it |
| Bun | 1.3 |
| Terraform | for `make lint` only |
| GitHub CLI | `gh`, for webhook forwarding |

```bash
make bootstrap && make up && make seed
```

`make bootstrap` installs every suite's dependencies (one virtualenv per
suite under `.venv/`, `bun install`, `go mod download`) and copies
`.env.example` to `.env`. `make up` starts Postgres with the migrations
applied, Redis, the Pub/Sub emulator with every topic, intake and the scorer;
`make up MLFLOW=1` adds an empty MLflow registry. `make seed` loads a fixture
tenant: its repositories, settings, mined pull requests and a few scores.

```bash
make test                   # every CI test suite, with its own throwaway Postgres
make test-scorer            # one suite
make lint                   # REFERENCE.md, gofmt and go vet, terraform fmt and validate, branch name
make build-site             # this site
make logs SERVICE=scorer    # follow one service
make down                   # make reset also deletes the volumes
```

### Send a pull request without GitHub

Publish a recorded `PrFeatures` message to the scorer, replay a signed
webhook into intake, or forward live events from a test repository:

```bash
make replay
make replay FIXTURE=fixtures/webhooks/pull_request.opened.json

gh webhook forward --repo=<org>/<test-repo> --events=pull_request \
  --url=http://localhost:8081/webhook --secret=local-webhook-secret
```

There is no model in the local stack, so the scorer stores the pull request
unranked, `model_unavailable`, and the queue still shows it (fail open). The
services that need a GitHub App, an LLM key or Google Cloud (the pr-miner,
outcome labeller, check runs, explainer, score log writer and dashboard
sign-in) are not in the stack; `infra/docker/local/README.md` says how to run
each on the host.

### Train locally

The outcome model trains on CPU from the mined data release, which is not in
git:

```bash
make train RIFFLE_DATA=/path/to/dataset_merged.parquet    # RIFFLE_FAST=1 for a 5-repo check
```

It runs the training notebook and its bias, SHAP and gate scripts in the
training image and writes the results to `out/train`. To serve the model
locally, start the registry (`make up MLFLOW=1`) and upload the model to
`http://localhost:5000` as the scorer's README describes.
