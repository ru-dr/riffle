# local

The Compose stack behind `make up` (run from the repo root; settings from `.env`, see `.env.example`).

```bash
make up          # Postgres (migrated), Redis, Pub/Sub emulator, intake, scorer; MLFLOW=1 adds a registry
make seed        # the fixture tenant
make replay      # a fixture through the scorer; FIXTURE=fixtures/webhooks/<event>.<action>.json goes to intake
make down        # stop (make reset also deletes the volumes)
```

| Service | Port | |
| --- | --- | --- |
| `postgres` | 5432 | Migrations applied by `migrate`; `grants` creates the services' login (`DB_USER`) |
| `redis` | 6379 | intake's dedupe store |
| `pubsub` | 8085 | Emulator; `pubsub-init` creates every topic of `infra/pubsub/topics.json` |
| `mlflow` | 5000 | Empty model registry, opt-in (`MLFLOW=1`, about 2 GB of memory) |
| `intake` | 8081 | `services/intake` |
| `scorer` | none | `services/scorer` |

Ports are bound to 127.0.0.1. With no model registered the scorer stores every PR unranked (`model_unavailable`).
Services that need a GitHub App, GCS or KMS (pr-miner, outcome-labeler, app-github, explainer, scorelog-writer,
the dashboard) are not in the stack. `testdb.sh` is `make test`'s own Postgres on port 55432.
