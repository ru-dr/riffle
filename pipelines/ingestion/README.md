# ingestion

Turns source data into the schemas training and serving share, so the two never disagree about what a field means.

- `repo_miner/`: mines GitHub repositories into the training tables (also the library behind `services/pr-miner`).
- `corpus_load/`: loads a mined dataset into Postgres `mined_prs` as the shared training corpus.
