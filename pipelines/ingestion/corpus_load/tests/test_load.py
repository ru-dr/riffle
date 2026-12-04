"""The corpus load: checks and value conversion without a database, and the load itself on a real Postgres with the
real migrations (skipped unless CORPUS_TEST_DATABASE_URL points at an empty database as an admin):

    docker run -d --name pg -e POSTGRES_PASSWORD=pw -p 5432:5432 postgres:17
    CORPUS_TEST_DATABASE_URL=postgresql://postgres:pw@localhost:5432/postgres python -m pytest pipelines/ingestion/corpus_load/tests
"""
import os
import sys
import zipfile
from pathlib import Path

import pandas as pd
import pytest

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[3]
sys.path.insert(0, str(HERE.parent))
import load  # noqa: E402

COLUMNS = {"repo": "text", "pr_number": "bigint", "LA": "double precision", "label_bad": "boolean",
           "satd_added": "bigint", "created_at": "timestamp with time zone", "close_reason": "text"}


def frame(**over):
    base = {"repo": ["a/b", "a/b"], "pr_number": [1, 2], "LA": [3.0, float("nan")],
            "label_bad": [True, None], "satd_added": [2.0, float("nan")],
            "created_at": [pd.Timestamp("2026-01-02T03:04:05Z"), pd.NaT], "close_reason": ["merged", None]}
    base.update(over)
    return pd.DataFrame(base)


def test_plan_loads_known_columns_and_lists_missing_ones():
    df = frame().drop(columns=["close_reason"])
    cols, missing = load.plan(df, COLUMNS)
    assert cols == [c for c in COLUMNS if c != "close_reason"] and missing == ["close_reason"]


def test_plan_refuses_a_column_the_table_lacks():
    with pytest.raises(load.LoadError, match="new_feature"):
        load.plan(frame(new_feature=[1, 2]), COLUMNS)


def test_plan_refuses_the_same_pr_twice():
    with pytest.raises(load.LoadError, match="a/b#1"):
        load.plan(frame(pr_number=[1, 1]), COLUMNS)


def test_plan_refuses_rows_without_a_key():
    with pytest.raises(load.LoadError, match="no repo"):
        load.plan(frame(repo=["a/b", None]), COLUMNS)


def test_nulls_stay_null_and_values_keep_their_meaning():
    got = list(load.rows(frame(), list(COLUMNS), COLUMNS))
    assert got[0] == ("a/b", 1, 3.0, True, 2, "2026-01-02T03:04:05+00:00", "merged")
    assert got[1] == ("a/b", 2, None, None, None, None, None)      # never 0 or False (null is not a pass)
    assert load.convert(False, "boolean", "x") is False and load.convert(0.0, "double precision", "x") == 0.0


def test_a_fraction_in_a_whole_number_column_is_refused():
    with pytest.raises(load.LoadError, match="satd_added"):
        load.convert(1.5, "bigint", "satd_added")


def test_reads_the_dataset_out_of_the_release_zip(tmp_path):
    frame().to_parquet(tmp_path / "d.parquet")
    with zipfile.ZipFile(tmp_path / "r.zip", "w") as z:
        z.write(tmp_path / "d.parquet", load.ZIP_MEMBER)
    assert len(load.read_dataset(tmp_path / "r.zip")) == 2
    with pytest.raises(load.LoadError, match="no other.parquet"):
        load.read_dataset(tmp_path / "r.zip", "other.parquet")


# ---- on Postgres, with the migrations and row-level security

URL = os.environ.get("CORPUS_TEST_DATABASE_URL")
MIGRATIONS = sorted((ROOT / "infra" / "db" / "migrations").glob("*.sql"))


@pytest.fixture(scope="module")
def db():
    if not URL:
        pytest.skip("set CORPUS_TEST_DATABASE_URL to run against Postgres")
    import psycopg
    from psycopg.conninfo import make_conninfo
    with psycopg.connect(URL, autocommit=True) as c:
        c.execute("DROP SCHEMA public CASCADE; CREATE SCHEMA public")
        c.execute("DROP ROLE IF EXISTS corpus_admin_test; DROP ROLE IF EXISTS corpus_app_test")
        for m in MIGRATIONS:
            c.execute(m.read_text().split("-- migrate:down")[0].replace("-- migrate:up", ""))
        c.execute("CREATE ROLE corpus_admin_test LOGIN PASSWORD 'pw' IN ROLE riffle_corpus_loader")
        c.execute("CREATE ROLE corpus_app_test LOGIN PASSWORD 'pw' IN ROLE riffle_app")
        c.execute("INSERT INTO tenants (tenant_id, account_login, account_type) VALUES ('7', 'acme', 'Organization')")
    return {"admin": URL, "loader": make_conninfo(URL, user="corpus_admin_test", password="pw"),
            "app": make_conninfo(URL, user="corpus_app_test", password="pw")}


def dataset(tmp_path, **over):
    df = frame(**over).drop(columns=["created_at"])
    df["created_at"] = pd.to_datetime(["2026-01-02T03:04:05Z", "2026-01-03T00:00:00Z"])
    path = tmp_path / "dataset.parquet"
    df.to_parquet(path)
    return path


def test_loads_the_corpus_then_updates_it(db, tmp_path):
    import psycopg
    first = load.load_corpus(db["loader"], dataset(tmp_path))
    assert (first["inserted"], first["updated"]) == (2, 0)
    again = load.load_corpus(db["loader"], dataset(tmp_path, label_bad=[False, True]))
    assert (again["inserted"], again["updated"]) == (0, 2)              # labels settle: updated, not duplicated
    with psycopg.connect(db["admin"]) as c:
        got = c.execute('SELECT tenant_id, pr_number, "label_bad", "LA", "satd_added" FROM mined_prs '
                        "ORDER BY pr_number").fetchall()
    assert got == [(None, 1, False, 3.0, 2), (None, 2, True, None, None)]


def test_a_dry_run_writes_nothing(db, tmp_path):
    import psycopg
    with psycopg.connect(db["admin"]) as c:
        before = c.execute("SELECT count(*) FROM mined_prs").fetchone()[0]
    report = load.load_corpus(db["loader"], dataset(tmp_path, pr_number=[100, 101]), dry_run=True)
    assert report["rows"] == 2 and "inserted" not in report
    with psycopg.connect(db["admin"]) as c:
        assert c.execute("SELECT count(*) FROM mined_prs").fetchone()[0] == before


def test_the_loader_cannot_touch_a_tenants_rows(db):
    import psycopg
    with psycopg.connect(db["loader"]) as c:
        c.execute("SET ROLE riffle_corpus_loader")
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            c.execute("INSERT INTO mined_prs (tenant_id, repo, pr_number) VALUES ('7', 'a/b', 9)")


def test_a_service_cannot_write_the_corpus_but_reads_it(db):
    import psycopg
    with psycopg.connect(db["app"]) as c:
        c.execute("SET app.tenant_id = '7'")
        assert c.execute("SELECT count(*) FROM mined_prs WHERE tenant_id IS NULL").fetchone()[0] >= 2
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            c.execute("INSERT INTO mined_prs (tenant_id, repo, pr_number) VALUES (NULL, 'a/b', 10)")
