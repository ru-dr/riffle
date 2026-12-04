# corpus_load

Loads the public training corpus into Postgres (ADR 0029): the repo miner's dataset table (one row per closed PR,
contract `mined_dataset`) as rows of `mined_prs` with `tenant_id` null. The trainer trains on these rows and the
scorer reads a repo's history from them, so until they are loaded every repo scores as if it had no history.

The source is the team store's export (ADR 0015): the release zip (`riffle_mined_v0.1.zip`, which holds
`dataset_merged.parquet`) or a dataset parquet. The snapshot and commit-feature tables are not loaded: `mined_prs`
holds the dataset grain only.

## What it guarantees

| Rule | How |
| --- | --- |
| Only the corpus is written | It runs as `riffle_corpus_loader`, whose policy allows `tenant_id` null rows only (`infra/db/migrations/20261203000001_corpus_loader.sql`). Services (`riffle_app`) cannot write null rows |
| All or nothing | One transaction: the file is staged with `COPY`, then inserted |
| Re-running is safe | A PR already in the corpus (same repo and number) is updated, not duplicated, so settled labels move forward |
| The table and file agree | A column the table lacks stops the load (add its migration first). Columns the file lacks (an older miner) stay null and are listed |
| Null is not a pass | Null stays null; a fraction in a whole-number column or a non-boolean in a boolean column stops the load |

## Running it

Whoever loads needs the role: add it to your entry in `db_people` in `infra/terraform/envs/staging/terraform.tfvars`
(`database_roles = ["riffle_readonly", "riffle_corpus_loader"]`) and apply. Then connect through `db-proxy`
(`infra/k8s/tools/db-proxy.yaml`):

```bash
kubectl apply -f infra/k8s/tools/db-proxy.yaml
kubectl -n riffle-workers wait --for=condition=Ready pod/db-proxy
kubectl -n riffle-workers port-forward pod/db-proxy 5432:5432 &
pip install pandas pyarrow 'psycopg[binary]'
DSN="host=127.0.0.1 port=5432 dbname=riffle user=<your email> sslmode=disable password=$(gcloud sql generate-login-token)"
python pipelines/ingestion/corpus_load/load.py riffle_mined_v0.1.zip --dsn "$DSN" --dry-run   # checks only
python pipelines/ingestion/corpus_load/load.py riffle_mined_v0.1.zip --dsn "$DSN"
kubectl delete -f infra/k8s/tools/db-proxy.yaml
```

It prints the rows read, the columns loaded, the columns the file lacks, and how many rows were inserted and updated.

There is no schedule: a load follows a new corpus release, by hand. The Airflow stack (ADR 0013) cannot reach the
database, which has no public IP.

## Tests

`tests/test_load.py`: the checks and conversion with no database, and the load with row-level security on a real
Postgres when `CORPUS_TEST_DATABASE_URL` is set (CI job `pipelines` sets it).
