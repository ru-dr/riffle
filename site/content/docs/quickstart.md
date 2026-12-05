## Prerequisites

| Tool | Version |
| --- | --- |
| Docker | with Compose |
| Go | 1.27 |
| Python | 3.12, or [uv](https://docs.astral.sh/uv/), which fetches it |
| Bun | 1.3 |
| Terraform | for `make lint` only |
| GitHub CLI | `gh`, for webhook forwarding |

## Run the stack

```bash
git clone git@github.com:ru-dr/riffle.git && cd riffle
make bootstrap && make up && make seed
```

`make bootstrap` installs every suite's dependencies (one virtualenv per suite under `.venv/`, `bun install`,
`go mod download`) and copies `.env.example` to `.env`. `make up` starts Postgres 17 with the migrations applied,
Redis, the Pub/Sub emulator with every topic, intake and the scorer; `make up MLFLOW=1` adds an empty MLflow
registry. `make seed` loads the fixture tenant (`acme-corp`): its repositories, settings, mined pull requests and a
few scores.

## Everyday commands

```bash
make test                   # every CI test suite, with its own throwaway Postgres
make test-scorer            # one suite
make lint                   # REFERENCE.md, gofmt and go vet, terraform fmt and validate, branch name
make build                  # the site and the app
make logs SERVICE=scorer    # follow one service
make down                   # make reset also deletes the volumes
```

## Send a pull request without GitHub

Publish a recorded PrFeatures message to the scorer, replay a signed webhook into intake, or forward live events
from a test repository:

```bash
make replay
make replay FIXTURE=fixtures/webhooks/pull_request.opened.json

gh webhook forward --repo=<org>/<test-repo> --events=pull_request \
  --url=http://localhost:8081/webhook --secret=local-webhook-secret
```

The trained model is not in git, so locally the scorer stores and publishes the pull request unranked,
`model_unavailable`: the queue still shows it (fail open). The services that need a GitHub App, an LLM key or GCP
(the pr-miner, outcome labeller, check runs, explainer, score log writer and dashboard sign-in) are not in the
stack; `infra/docker/local/README.md` says how to run each on the host.

## Train locally

The outcome model trains on CPU from the mined data release, which is not in git:

```bash
make train RIFFLE_DATA=/path/to/dataset_merged.parquet    # RIFFLE_FAST=1 for a 5-repo check
```

It runs the training notebook and its bias, SHAP and gate scripts in the training image and writes the results to
`out/train`. To serve the model locally, start the registry (`make up MLFLOW=1`) and upload the model to
`http://localhost:5000` as the scorer's README describes.
