"""outcome_prs and mined_prs on a real Postgres with the real migrations, as a riffle_app login (row-level security
on). Skipped unless LABELER_TEST_DATABASE_URL points at an empty database as an admin:

    docker run -d --name pg -e POSTGRES_PASSWORD=pw -p 5432:5432 postgres:17
    LABELER_TEST_DATABASE_URL=postgresql://postgres:pw@localhost:5432/postgres python -m pytest tests
"""
import os

import pytest

from conftest import MERGE_SHA, REPO, ROOT, TENANT, Clock, FakeGitHub, event, utc

URL = os.environ.get("LABELER_TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not URL, reason="set LABELER_TEST_DATABASE_URL to run against Postgres")
MIGRATIONS = sorted((ROOT / "infra" / "db" / "migrations").glob("*.sql"))


@pytest.fixture(scope="module")
def admin():
    import psycopg
    c = psycopg.connect(URL, autocommit=True)
    c.execute("DROP SCHEMA public CASCADE; CREATE SCHEMA public")
    c.execute("DROP ROLE IF EXISTS labeler_test")
    for m in MIGRATIONS:
        c.execute(m.read_text().split("-- migrate:down")[0].replace("-- migrate:up", ""))
    c.execute("CREATE ROLE labeler_test LOGIN PASSWORD 'pw' IN ROLE riffle_app")
    c.execute("INSERT INTO tenants (tenant_id, account_login, account_type) VALUES "
              "('48213', 'acme-corp', 'Organization'), ('99', 'other', 'User')")
    # the tenant's row (as the pr-miner writes it), another tenant's and the public corpus's for the same PR
    c.execute("INSERT INTO mined_prs (tenant_id, repo, pr_number, \"LA\") VALUES "
              "('48213', %s, 42, 120), ('99', %s, 42, 5), (NULL, %s, 42, 7)", (REPO, REPO, REPO))
    yield c
    c.close()


@pytest.fixture(scope="module")
def db(admin):
    from psycopg.conninfo import make_conninfo

    from outcome_labeler.store import Db
    return Db(make_conninfo(URL, user="labeler_test", password="pw"))


def test_a_merge_and_its_revert_reach_the_tenants_row_only(admin, db):
    from outcome_labeler.labeler import Labeler
    gh, clock = FakeGitHub(), Clock()
    gh.ci_by_sha[MERGE_SHA] = ("success", None)
    lab = Labeler(db, gh, now=clock)
    lab.handle(event("pr_closed"))
    gh.add_commit("e1" + "0" * 38, 'Revert "Add retry to payment webhook handler"', "2026-11-28T16:40:00Z", [])
    clock.set("2026-11-28T17:00:00Z")
    lab.handle(event("push", commit_shas=["e1" + "0" * 38]))

    rows = admin.execute('SELECT tenant_id, "LA", label_merged, outcome_3class, days_to_revert, label_revert, '
                         'label_bad, ci_observed, observed_through, merged_at FROM mined_prs ORDER BY tenant_id').fetchall()
    mine = [r for r in rows if r[0] == TENANT][0]
    assert mine[1:8] == (120.0, True, "lands_clean", 3.0, True, True, True)     # features untouched
    assert mine[8] == utc("2026-11-28T17:00:00Z") and mine[9] == utc("2026-11-25T16:40:00Z")
    for other in (r for r in rows if r[0] != TENANT):
        assert other[2:] == (None,) * 8                                        # never another tenant, never the corpus


def test_state_round_trips_and_is_isolated(db):
    s = db.get(TENANT, REPO, 42)
    assert s.merge_commit_sha == MERGE_SHA and s.merge_labels["label_merged"] is True and s.days_to_revert == 3.0
    assert [x.pr_number for x in db.merged_since(TENANT, REPO, utc("2026-11-01T00:00:00Z"))] == [42]
    assert [x.pr_number for x in db.by_merge_sha(TENANT, REPO, MERGE_SHA)] == [42]
    assert [x.pr_number for x in db.unsettled(TENANT)] == [42]
    assert db.get("99", REPO, 42) is None and db.unsettled("99") == []
    assert db._run("", lambda c: c.execute("SELECT count(*) FROM outcome_prs").fetchone()[0]) == 0


def test_a_missing_row_is_reported_not_inserted(admin, db):
    assert db.write_mined(TENANT, REPO, 7, {"label_merged": True}) is False
    assert admin.execute("SELECT count(*) FROM mined_prs WHERE pr_number = 7").fetchone()[0] == 0


def test_services_cannot_delete(db):
    import psycopg
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        db._run(TENANT, lambda c: c.execute("DELETE FROM outcome_prs"))


def test_deleting_the_tenant_deletes_its_state(admin, db):
    admin.execute("DELETE FROM tenants WHERE tenant_id = %s", (TENANT,))
    assert db.get(TENANT, REPO, 42) is None
