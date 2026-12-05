# repo_miner

Mines a cloned GitHub repository into training rows: one row per closed PR, every feature computed as of the PR's
open (point-in-time), plus the outcome labels. The same code runs as a library in `services/pr-miner` (one open PR
per webhook, `library.py`) and its backfill, and `services/outcome-labeler` imports its label modules.

Output tables, each with a contract in `contracts/`:

| Table | Grain | Contract |
|---|---|---|
| dataset | one row per closed PR | `mined_dataset` |
| snapshots | one row per PR moment while open | `mined_snapshot` |
| commit features | one row per head commit | `mined_commit_features` |

They are joined at load time by `pipelines/training/frames.py`, never stored merged. A null label means "not
observed", never a pass.

## Install

```bash
pip install -r requirements.txt   # git and the standard library are enough for the core; the rest are optional stages
cp .env.example .env              # loaded automatically; a real env var wins
```

## Run

```bash
# one repo (full clone, no --depth)
git clone https://github.com/ORG/REPO cloned_repos/ORG_REPO
python mine_repo.py --repo cloned_repos/ORG_REPO --owner ORG --name REPO --out ORG_REPO.parquet --max-prs 500

# many repos from a list (repos.txt: one URL per line, optional "[domain: ...]" tag)
python build_dataset.py --repos-file repos.txt --out dataset.parquet --max-prs 200
python snapshots.py --help                          # build the snapshot tables from what mining stored
python merge_shards.py --out dataset.parquet        # join the files of a --shard K/N run
```

`python build_dataset.py --help` and `python mine_repo.py --help` list every flag.

## Environment

| Variable | Meaning |
|---|---|
| `GITHUB_TOKEN` | GitHub token (read access). Without it: 60 requests/hour and no labels |
| `GITHUB_TOKENS` | optional extra tokens of your own accounts, used in turn when one runs out of quota |
| `LLM_BACKEND` | `claude_cli` (default, headless Claude Code) or `api` |
| `LLM_MODEL`, `LLM_API_KEY`, `LLM_BASE_URL` | model, key and endpoint for the `api` backend. `--no-llm` sends nothing |
| `RIFFLE_GIT_TIMEOUT_S`, `RIFFLE_GIT_BLAME_TIMEOUT_S`, `RIFFLE_GIT_LONG_TIMEOUT_S` | git timeouts (300, 120, 3600 s); a timeout is null, never 0 |
| `RIFFLE_SEMGREP_RULES` | local semgrep rules; otherwise `--config auto` fetches rules from semgrep.dev |
| `RIFFLE_NO_API_CACHE=1` | turn off the on-disk GitHub cache in `ci_cache/` |
| `RIFFLE_LOG_LEVEL`, `RIFFLE_TRACE` | run trace level and file (`logs/run-*.trace.jsonl`) |
| `RIFFLE_SYNC_URL`, `RIFFLE_SYNC_TOKEN` | optional team store for sharded runs; used only with `--sync` (off by default, output stays local) |

With the LLM on (the default), the diff of each in-scope PR is sent to the LLM backend with obvious secrets redacted.

## Versioning

`version.py` follows semver: MAJOR when output columns or their meaning change, MINOR for new flags or fixed labels,
PATCH for output-identical fixes. Each mined schema records the miner version it was written for; CI checks the
miner's columns and the schemas match both ways.

## Tests

```bash
python -m pytest pipelines/ingestion/repo_miner/tests -q   # no network, semgrep or LLM needed
```
