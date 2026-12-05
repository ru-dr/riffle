# contracts

JSON Schemas (draft 2020-12): the source of truth for every message that crosses a service boundary and for the
config files organisations write. Every rule kind, setting and default is listed in [`REFERENCE.md`](REFERENCE.md),
generated from the schemas.

## Schemas

| Schema | Producer | Consumer |
| --- | --- | --- |
| `pr_event` | intake | pr-miner |
| `installation_event` | intake | app (tenant workflow) |
| `outcome_event` | intake | outcome-labeler |
| `pr_features` | pr-miner | scorer |
| `score_result` | scorer | app |
| `score_log` | scorer | scorelog-writer |
| `explanation` | scorer, explainer (optional) | app (a Postgres row, not a message) |
| `mined_features` | repo miner | scorer, training |
| `mined_dataset`, `mined_snapshot`, `mined_commit_features` | repo miner | training (`pipelines/training/frames.py`) |
| `outcome_import` | organisation systems (`POST /v1/outcomes`) | label mining |
| `mined_history` | none (deprecated) | none |
| `org_config` | organisation: `.github/riffle.yml` (org `.github` repo, then each repo) | app, scorer, dashboard, model health |
| `org_rules` | organisation: `riffle/rules.yml` (org), `.github/riffle/rules.yml` (repo) | scorer (rule compiler), training, trainer |

Config loading order: built-in defaults, org file, repo file (repo wins), then `organization.locked_keys` restored
from the org file. Files are read from the default branch only. Examples are in `fixtures/config/`.

## Custom keywords

JSON Schema ignores these; loaders and the compiler read them. Never remove them.

| Keyword | Meaning |
| --- | --- |
| `x-riffle-version` | The schema's version. Config files must match its major |
| `x-riffle-merge` | `union` or `replace` (default) for arrays when org and repo files merge |
| `x-riffle-org-only` | Ignored in repo files |
| `x-riffle-sink` | Where a rule goes: `feature`, `label`, `link`, `filter` |
| `x-riffle-compiles-to` | Model columns a rule kind produces |
| `x-riffle-model-columns` | The fixed declared column set; changing it is a major bump and a retrain |
| `x-riffle-phase` | `later`: specified but not built |
| `x-riffle-decision-pending` | The default is not final |
| `x-riffle-code-checks` | Cross-field rules the schema cannot express; code enforces them |
| `x-riffle-non-input`, `x-riffle-diff-derived` | Mined columns a model must not read, or that are nulled when the at-open diff is unknown |

Column descriptions in the mined schemas are read by code (`"never a model input"` marks an outcome column).

## Rules

- Any schema change is breaking: add a field as optional, backfill, then require it. Bump every consumer together,
  bump `x-riffle-version` (minor: optional keys or defaults; major: renames or removals) and regenerate
  `REFERENCE.md`.
- `null` means not declared or not enough history; `0` means measured and found none. Never coerce one into the other.
- `explanation` stays nullable: null means the explainer degraded, the rank is still valid.
- `delivery_id` is the idempotency key end to end; `model_version` is pinned per request.
- Settings (`org_config`) never change what the model sees; anything that does belongs in `org_rules`.
- Credentials appear only as secret references, never as values.

## Flat form

Every contract's data flattens losslessly to JSON Pointer keys (`flatten.py`). `flat_keys.json` lists every key
pattern with its type and default; it is generated with `REFERENCE.md`.

```python
from flatten import flatten, unflatten
flatten({"rules": [{"id": "a"}]})   # {"/rules/0/id": "a"}
unflatten(flat, schema)              # the schema decides list index vs object key
```

## Checks

```bash
pip install pytest jsonschema pyyaml
python contracts/gen_reference.py           # regenerate REFERENCE.md and flat_keys.json after a schema change
python contracts/gen_reference.py --check   # CI: fails if they are stale
python -m pytest contracts/tests -q
```

The repo miner's tests check that it writes exactly the mined schemas' columns and that its rows validate.
