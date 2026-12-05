# docker

| Directory | |
| --- | --- |
| [`local/`](local) | The Compose stack behind `make up`: Postgres with the migrations, Redis, the Pub/Sub emulator, intake and the scorer (MLflow opt-in); and the scripts behind `make seed`, `make replay` and `make test`'s Postgres |
| [`airflow/`](airflow) | The Docker Compose stack that runs Airflow locally and on a single VM ([ADR 0013](../../docs/adr/0013-airflow-on-a-compose-vm.md)) |
| [`riffle-data/`](riffle-data) | The team store for mined data and run logs |
| [`outcome-training/`](outcome-training), [`outcome-trainer/`](outcome-trainer) | The outcome model's training images (`make train` runs the first) |

Each service's own Dockerfile is in its folder under `services/`.

Local defaults to the stub explainer — no GPU required to run the product.
