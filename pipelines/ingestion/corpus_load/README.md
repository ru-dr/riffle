# corpus_load

Loads the training corpus (the repo miner's dataset table, contract `mined_dataset`) into Postgres `mined_prs` with
`tenant_id` null. The trainer trains on these rows and the scorer reads repo history from them; until they are
loaded every repo scores as if it had no history.

Input: a dataset parquet, or a zip holding `dataset_merged.parquet`.

## Run

The connecting user needs the `riffle_corpus_loader` role (migration `20261203000001_corpus_loader.sql`), which may
write `tenant_id` null rows only.

```bash
pip install pandas pyarrow 'psycopg[binary]'
python pipelines/ingestion/corpus_load/load.py <dataset.zip or .parquet> --dsn "$DSN" --dry-run   # checks only
python pipelines/ingestion/corpus_load/load.py <dataset.zip or .parquet> --dsn "$DSN"
```

`DSN` is a libpq connection string (`host=... port=5432 dbname=riffle user=... password=...`).

- One transaction: all rows or none. A PR already loaded (same repo and number) is updated, not duplicated.
- A column `mined_prs` lacks stops the load (add its migration first); columns the file lacks stay null.
- Null stays null: a fraction in an integer column or a non-boolean in a boolean column stops the load.

## Tests

```bash
CORPUS_TEST_DATABASE_URL=postgresql://... python -m pytest pipelines/ingestion/corpus_load/tests -q
```

Without `CORPUS_TEST_DATABASE_URL` the Postgres tests skip.
