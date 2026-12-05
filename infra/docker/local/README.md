# local

The Compose stack behind `make up`, and the scripts behind `make seed`, `make replay` and `make test`. Run
everything from the repo root through the `Makefile`; `make help` lists the targets.

```bash
make bootstrap                # every suite's dependencies; writes .env from .env.example
make up                       # the stack below, built and healthy (MLFLOW=1 adds the registry)
make seed                     # the fixture tenant
make replay                   # fixtures/pr_features/pull_request.opened.json through the scorer
make replay FIXTURE=fixtures/webhooks/pull_request.opened.json    # a signed webhook through intake
make down                     # stop (make reset also deletes the database and the registry)
```

| Service | Host port | What it is |
| --- | --- | --- |
| `postgres` | `5432` | Postgres 17. `migrate` applies `infra/db/migrations` with dbmate, as the cluster's `db-migrate` Job does; `grants` ([`grants.sql`](grants.sql)) makes the services' login `DB_USER`, a `riffle_app` and `riffle_lifecycle` member |
| `redis` | `6379` | intake's dedupe store |
| `pubsub` | `8085` | The Pub/Sub emulator. `pubsub-init` ([`pubsub_init.py`](pubsub_init.py)) creates every topic and subscription of `infra/pubsub/topics.json` under its bare name |
| `mlflow` | `5000` | An empty model registry (SQLite and artifacts on a volume). Opt-in, `make up MLFLOW=1` (profile `mlflow`): it takes about 2 GB of memory |
| `intake` | `8081` | `services/intake`, built from its Dockerfile |
| `scorer` | none | `services/scorer`, built from its Dockerfile, consuming `scorer-pr-features` |

Ports are bound to `127.0.0.1` and can be changed in `.env`.

| File | |
| --- | --- |
| [`compose.yaml`](compose.yaml) | The stack |
| [`grants.sql`](grants.sql) | The local login, after the migrations |
| [`pubsub_init.py`](pubsub_init.py) | Topics and subscriptions on the emulator |
| [`seed.py`](seed.py) | `make seed`: tenant `48213` (`acme-corp`) and its repos from `fixtures/webhooks/installation.created.json`, `tenant_settings` from `fixtures/config/org.riffle.yml`, `mined_prs` rows copied from `fixtures/pr_features/pull_request.opened.json`, and four `score_results` |
| [`replay.py`](replay.py) | `make replay`: a webhook is signed with `WEBHOOK_SECRET` and POSTed to intake, and the messages it published are printed; a PrFeatures file is published to `pr-features` and the scorer's ScoreResult is printed |
| [`testdb.sh`](testdb.sh) | `make test`'s throwaway Postgres on port 55432 |

## What runs locally and what does not

- **The scorer has no model.** The trained models are not in git, so with an empty registry every PR is stored and
  published unranked, `model_unavailable` (fail open). To rank, train (`make train`, which needs the data
  release), start the registry (`make up MLFLOW=1`) and upload the model to `http://localhost:5000` as in
  "Uploading the model" in `services/scorer/README.md`.
- **intake publishes to `pr-events`, and nothing local reads it.** The pr-miner needs a GitHub App to fetch the PR,
  so it is not in the stack; `make replay` reads the messages from its subscription to show them. Publishing a
  PrFeatures file (the default `make replay`) stands in for it.
- **Not in the stack:** pr-miner, outcome-labeler, app-github and explainer need a GitHub App (and the explainer an
  LLM key, off by default); scorelog-writer needs a GCS bucket and Cloud KMS, which have no emulator; the app's
  dashboard needs a GitHub OAuth client to sign in. Each can run on the host against this stack with its settings
  from `.env` (`set -a; . ./.env; set +a`); see `.env.example` and each service's README.

## Invariants

- **The services log in as a `riffle_app` member, never the admin**, so row-level security applies locally as in
  the cluster. Only `migrate`, `grants` and `make seed` use the admin.
- **The schema is `infra/db/migrations`, applied by dbmate.** Nothing here creates a table.
- **`make test` never touches this database.** The Postgres tests drop and recreate the public schema, so they get
  their own container ([`testdb.sh`](testdb.sh)).
