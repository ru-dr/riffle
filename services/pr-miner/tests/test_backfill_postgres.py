"""repo_backfills and the mined_prs upsert on a real Postgres with the real migrations, as a login with riffle_app and
riffle_lifecycle (row-level security on). Skipped unless PR_MINER_TEST_DATABASE_URL points at an empty database as an
admin:

    docker run -d --name pg -e POSTGRES_PASSWORD=pw -p 5432:5432 postgres:17
    PR_MINER_TEST_DATABASE_URL=postgresql://postgres:pw@localhost:5432/postgres python -m pytest tests
"""
import os

import pytest

from conftest import ROOT

URL = os.environ.get("PR_MINER_TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not URL, reason="set PR_MINER_TEST_DATABASE_URL to run against Postgres")
MIGRATIONS = sorted((ROOT / "infra" / "db" / "migrations").glob("*.sql"))


@pytest.fixture(scope="module")
def admin():
    import psycopg
    c = psycopg.connect(URL, autocommit=True)
    c.execute("DROP SCHEMA public CASCADE; CREATE SCHEMA public")
    c.execute("DROP ROLE IF EXISTS backfill_test")
    for m in MIGRATIONS:
        c.execute(m.read_text().split("-- migrate:down")[0].replace("-- migrate:up", ""))
    c.execute("CREATE ROLE backfill_test LOGIN PASSWORD 'pw' IN ROLE riffle_app, riffle_lifecycle")
    c.execute("INSERT INTO tenants (tenant_id, account_login, account_type) VALUES "
              "('48213', 'acme-corp', 'Organization'), ('99', 'other', 'User')")
    yield c
    c.close()


@pytest.fixture(scope="module")
def store(admin):
    from psycopg.conninfo import make_conninfo

    from pr_miner.backfill import Store
    return Store(make_conninfo(URL, user="backfill_test", password="pw"))


def as_tenant(admin, tenant, sql, args=()):
    """Run as riffle_app with app.tenant_id set, like the installation worker and the dashboard."""
    with admin.transaction():
        admin.execute("SET LOCAL ROLE riffle_app")
        admin.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
        admin.execute(sql, args)


def status(admin, repo_id):
    return admin.execute("SELECT status, attempts FROM repo_backfills WHERE repo_id = %s", (repo_id,)).fetchone()


def test_enabling_a_repo_queues_a_backfill(admin):
    as_tenant(admin, "48213", "INSERT INTO repos (tenant_id, repo_id, full_name) VALUES ('48213', 1, 'acme/one')")
    as_tenant(admin, "48213", "INSERT INTO repos (tenant_id, repo_id, full_name, enabled) "
                              "VALUES ('48213', 2, 'acme/two', false)")
    assert status(admin, 1) == ("pending", 0)
    assert status(admin, 2) is None                                         # off: nothing to do
    admin.execute("UPDATE repo_backfills SET status = 'done' WHERE repo_id = 1")
    as_tenant(admin, "48213", "UPDATE repos SET enabled = true WHERE repo_id = 2")
    as_tenant(admin, "48213", "UPDATE repos SET enabled = true WHERE repo_id = 1")   # already on: no new request
    assert status(admin, 2) == ("pending", 0) and status(admin, 1) == ("done", 0)
    as_tenant(admin, "48213", "UPDATE repos SET enabled = false WHERE repo_id = 1")
    as_tenant(admin, "48213", "UPDATE repos SET enabled = true WHERE repo_id = 1")   # off then on: again
    assert status(admin, 1) == ("pending", 0)


def test_sweep_claim_and_tenant_isolation(admin, store):
    # repos from before the trigger existed: no request yet
    admin.execute("ALTER TABLE repos DISABLE TRIGGER repos_request_backfill")
    admin.execute("INSERT INTO repos (tenant_id, repo_id, full_name) VALUES ('99', 3, 'other/three')")
    admin.execute("ALTER TABLE repos ENABLE TRIGGER repos_request_backfill")
    assert store.active_tenants() == ["48213", "99"]
    assert store.sweep("99") == 1 and store.sweep("99") == 0
    assert store.claim("48213").tenant_id == "48213"
    r = store.claim("99")
    assert (r.repo_id, r.full_name, r.attempts) == (3, "other/three", 1)
    assert store.claim("99") is None                                        # running: not claimed twice
    store.retry(r, "boom", 0)
    r = store.claim("99")
    assert r.attempts == 2
    store.done(r, 5, 2)
    assert admin.execute("SELECT status, rows_written, rescored, error FROM repo_backfills WHERE repo_id = 3"
                         ).fetchone() == ("done", 5, 2, None)


def test_upsert_writes_the_tenants_rows_and_only_moves_forward(admin, store):
    admin.execute("INSERT INTO mined_prs (tenant_id, repo, pr_number, \"LA\") VALUES (NULL, 'acme/one', 1, 7)")
    row = {"repo": "acme/one", "pr_number": 1, "LA": 10, "label_merged": True,
           "observed_through": "2026-12-01T00:00:00Z"}
    assert store.upsert("48213", [row]) == 1
    assert store.upsert("48213", [{**row, "LA": 11, "observed_through": "2026-11-01T00:00:00Z"}]) == 0   # older
    assert store.upsert("48213", [{**row, "LA": 12, "observed_through": "2026-12-03T00:00:00Z"}]) == 1
    rows = admin.execute('SELECT tenant_id, "LA", label_merged FROM mined_prs WHERE repo = %s ORDER BY tenant_id',
                         ("acme/one",)).fetchall()
    assert rows == [("48213", 12.0, True), (None, 7.0, None)]               # the corpus row untouched
