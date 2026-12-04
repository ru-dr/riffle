"""Load the public training corpus into mined_prs (ADR 0029): the miner's dataset table, one row per closed PR, as
rows with tenant_id null. The source is the team store's export (ADR 0015): a dataset parquet, or the release zip
that holds dataset_merged.parquet.

    python pipelines/ingestion/corpus_load/load.py riffle_mined_v0.1.zip --dsn "host=... dbname=riffle user=..."

It runs as an admin with the riffle_corpus_loader role (infra/db/migrations/20261203000001_corpus_loader.sql), which
may write corpus rows only. One transaction: every row of the file is inserted, or updated where the corpus already
has that repo and PR (labels settle over time), and nothing is written if any check fails.

Checks before writing: every column of the file is a column of mined_prs (a new miner column needs its migration
first); no PR appears twice; nulls stay null (an unobserved label is never coerced, CLAUDE.md "Null is not a pass").
Columns the file lacks (an older miner) are left null and listed.
"""
from __future__ import annotations

import argparse
import io
import json
import math
import sys
import zipfile
from datetime import datetime
from pathlib import Path

import pandas as pd

ZIP_MEMBER = "dataset_merged.parquet"
KEY = ("repo", "pr_number")
# Columns the database fills or the load sets, never read from the file.
NOT_FROM_FILE = {"mined_pr_id", "tenant_id", "inserted_at"}


class LoadError(Exception):
    pass


def read_dataset(path: Path, member: str = ZIP_MEMBER) -> pd.DataFrame:
    if path.suffix == ".zip":
        with zipfile.ZipFile(path) as z:
            if member not in z.namelist():
                raise LoadError(f"{path} has no {member} (it has {', '.join(z.namelist())})")
            return pd.read_parquet(io.BytesIO(z.read(member)))
    return pd.read_parquet(path)


def table_columns(conn) -> dict[str, str]:
    """mined_prs's columns and their Postgres types, in table order."""
    rows = conn.execute(
        "SELECT column_name, data_type FROM information_schema.columns "
        "WHERE table_schema = current_schema() AND table_name = 'mined_prs' ORDER BY ordinal_position").fetchall()
    if not rows:
        raise LoadError("no mined_prs table: run the migrations first")
    return {name: kind for name, kind in rows if name not in NOT_FROM_FILE}


def plan(df: pd.DataFrame, columns: dict[str, str]) -> tuple[list[str], list[str]]:
    """The columns to load and those the file lacks. Raises on columns mined_prs does not have or duplicate PRs."""
    extra = sorted(set(df.columns) - set(columns))
    if extra:
        raise LoadError(f"columns not in mined_prs (add them with a migration first): {', '.join(extra)}")
    for k in KEY:
        if k not in df.columns:
            raise LoadError(f"the file has no {k} column")
        if df[k].isna().any():
            raise LoadError(f"{int(df[k].isna().sum())} rows have no {k}")
    dupes = df[df.duplicated(list(KEY), keep=False)]
    if len(dupes):
        sample = ", ".join(f"{r}#{n}" for r, n in dupes[list(KEY)].head(5).itertuples(index=False))
        raise LoadError(f"{len(dupes)} rows share a repo and PR number (e.g. {sample})")
    load = [c for c in columns if c in df.columns]
    missing = [c for c in columns if c not in df.columns]
    return load, missing


def _missing(v) -> bool:
    if v is None or v is pd.NaT:
        return True
    try:
        return bool(pd.isna(v))
    except (TypeError, ValueError):      # arrays and lists are values, not nulls
        return False


def convert(value, kind: str, column: str):
    """One value as Postgres expects it for the column's type. Null stays null; nothing else becomes null."""
    if _missing(value):
        return None
    if kind == "boolean":
        if isinstance(value, str):
            if value.lower() in ("true", "t", "1"):
                return True
            if value.lower() in ("false", "f", "0"):
                return False
            raise LoadError(f"{column}: {value!r} is not a boolean")
        return bool(value)
    if kind == "bigint":
        f = float(value)
        if not f.is_integer():
            raise LoadError(f"{column}: {value!r} is not a whole number")
        return int(f)
    if kind == "double precision":
        f = float(value)
        if math.isnan(f):
            return None
        return f
    if kind.startswith("timestamp"):
        if isinstance(value, str):
            return value
        if isinstance(value, pd.Timestamp):
            value = value.to_pydatetime()
        if isinstance(value, datetime):
            return value.isoformat()
        raise LoadError(f"{column}: {value!r} is not a time")
    if isinstance(value, (dict, list)):
        return json.dumps(value)
    if hasattr(value, "tolist"):           # numpy arrays and scalars
        v = value.tolist()
        return json.dumps(v) if isinstance(v, (dict, list)) else str(v)
    return str(value)


def rows(df: pd.DataFrame, load: list[str], columns: dict[str, str]):
    converted = [[convert(v, columns[c], c) for v in df[c].tolist()] for c in load]
    return zip(*converted)


def write(conn, df: pd.DataFrame, load: list[str], columns: dict[str, str]) -> tuple[int, int]:
    """Stage the rows with COPY, then insert or update them in mined_prs. Returns (inserted, updated)."""
    quoted = ", ".join(f'"{c}"' for c in load)
    conn.execute(f"CREATE TEMP TABLE corpus_stage ON COMMIT DROP AS SELECT {quoted} FROM mined_prs WITH NO DATA")
    with conn.cursor().copy(f"COPY corpus_stage ({quoted}) FROM STDIN") as copy:
        for row in rows(df, load, columns):
            copy.write_row(row)
    updates = ", ".join(f'"{c}" = EXCLUDED."{c}"' for c in load if c not in KEY)
    result = conn.execute(
        f"INSERT INTO mined_prs ({quoted}) SELECT {quoted} FROM corpus_stage "
        f"ON CONFLICT ON CONSTRAINT mined_prs_one_row_per_pr DO UPDATE SET {updates} "
        "RETURNING (xmax = 0)").fetchall()
    inserted = sum(1 for (new,) in result if new)
    return inserted, len(result) - inserted


def load_corpus(dsn: str, path: Path, role: str | None = "riffle_corpus_loader", dry_run: bool = False,
                member: str = ZIP_MEMBER) -> dict:
    import psycopg

    df = read_dataset(path, member)
    with psycopg.connect(dsn) as conn:
        if role:
            conn.execute(f'SET ROLE "{role}"')
        columns = table_columns(conn)
        load, missing = plan(df, columns)
        report = {"rows": len(df), "columns": len(load), "missing_columns": missing}
        if dry_run:
            conn.rollback()
            return report
        inserted, updated = write(conn, df, load, columns)
        conn.commit()
    return {**report, "inserted": inserted, "updated": updated}


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("path", type=Path, help="a dataset parquet, or the release zip")
    p.add_argument("--dsn", required=True, help="libpq connection string for the riffle database")
    p.add_argument("--member", default=ZIP_MEMBER, help=f"the parquet inside a zip (default {ZIP_MEMBER})")
    p.add_argument("--role", default="riffle_corpus_loader", help="role to SET before loading ('' for none)")
    p.add_argument("--dry-run", action="store_true", help="read and check only; write nothing")
    a = p.parse_args(argv)
    try:
        report = load_corpus(a.dsn, a.path, a.role or None, a.dry_run, a.member)
    except LoadError as e:
        print(f"corpus load: {e}", file=sys.stderr)
        return 1
    print(json.dumps(report, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
