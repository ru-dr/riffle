"""The mined_prs table (infra/db/migrations/*_mined_prs.sql, ADR 0029) holds mined_dataset rows: it must have every
column of contracts/mined_dataset.schema.json, no other miner column, and a Postgres type that can hold the
contract's values. A column added to the contract without the table (or the other way round) fails here, before the
trainer trains on a blank column or the scorer builds history without it.

Run: python -m pytest contracts/tests
"""
import json
import pathlib
import re

ROOT = pathlib.Path(__file__).resolve().parents[2]
CONTRACT = json.loads((ROOT / "contracts" / "mined_dataset.schema.json").read_text(encoding="utf-8"))["properties"]
[MIGRATION] = sorted((ROOT / "infra" / "db" / "migrations").glob("*_mined_prs.sql"))
TABLE_ONLY = {"mined_pr_id", "tenant_id", "inserted_at"}     # the table's own columns, not the miner's


def columns():
    up = MIGRATION.read_text(encoding="utf-8").split("-- migrate:down")[0]
    body = up[up.index("CREATE TABLE mined_prs ("):up.index("CONSTRAINT mined_prs_one_row_per_pr")]
    return {name: typ.strip() for name, typ in re.findall(r'^\s+"([^"]+)"\s+([a-z][a-z ]*?)(?:\s+(?:NOT NULL|GENERATED|REFERENCES|DEFAULT).*)?,?$',
                                                          body, re.M)}


def allowed(prop):
    """The Postgres types that hold the contract's values for one column."""
    kinds = prop.get("type", [])
    kinds = {kinds} if isinstance(kinds, str) else set(kinds)
    if "enum" in prop:
        kinds |= {type(v).__name__ for v in prop["enum"] if v is not None} and {"string"}
    kinds.discard("null")
    if not kinds:                                  # unpinned: blank in every sampled row
        return {"double precision", "text"}
    if kinds == {"string"}:
        return {"timestamptz"} if prop.get("format") == "date-time" else {"text", "timestamptz"}
    if kinds == {"boolean"}:
        return {"boolean"}
    if kinds == {"integer"}:
        return {"bigint", "double precision"}
    if kinds <= {"number", "integer"}:
        return {"double precision"}
    return {"text"}


def test_the_table_has_every_contract_column_and_no_other():
    cols = columns()
    miner = set(cols) - TABLE_ONLY
    assert sorted(set(CONTRACT) - miner) == [], "contract columns missing from mined_prs"
    assert sorted(miner - set(CONTRACT)) == [], "mined_prs columns not in the contract"


def test_each_column_can_hold_the_contract_values():
    cols = columns()
    wrong = {c: (cols[c], sorted(allowed(p))) for c, p in CONTRACT.items() if cols.get(c) not in allowed(p)}
    assert wrong == {}


def test_tenant_rows_are_isolated():
    up = MIGRATION.read_text(encoding="utf-8").split("-- migrate:down")[0]
    assert "FORCE ROW LEVEL SECURITY" in up and "riffle_current_tenant()" in up
    assert re.search(r"GRANT SELECT, INSERT, UPDATE ON mined_prs TO riffle_app", up)
