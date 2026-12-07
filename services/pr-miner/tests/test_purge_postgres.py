"""The tenant purge on a real Postgres: deleting_since, the purge role's limits and the cascade to every tenant table.

Skipped unless PR_MINER_TEST_DATABASE_URL points at an empty database as an admin.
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
    c.execute("DROP ROLE IF EXISTS purge_test")
    for m in MIGRATIONS:
        c.execute(m.read_text().split("-- migrate:down")[0].replace("-- migrate:up", ""))
    c.execute("CREATE ROLE purge_test LOGIN PASSWORD 'pw' IN ROLE riffle_tenant_purge")   # never riffle_app
    yield c
    c.close()


@pytest.fixture
def store(admin):
    from psycopg.conninfo import make_conninfo

    from pr_miner.purge import Store
    s = Store(make_conninfo(URL, user="purge_test", password="pw"))
    yield s
    s.conn.close()


def as_tenant(admin, tenant, sql, args=()):
    """Run as riffle_app with app.tenant_id set, like the installation worker."""
    with admin.transaction():
        admin.execute("SET LOCAL ROLE riffle_app")
        admin.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
        return admin.execute(sql, args)


def install(admin, tenant, login="acme-corp"):
    """The installation worker's upsert for `created`."""
    as_tenant(admin, tenant, "INSERT INTO tenants (tenant_id, account_login, account_type, status) "
                             "VALUES (%s, %s, 'Organization', 'active') ON CONFLICT (tenant_id) DO UPDATE SET "
                             "status = COALESCE('active', tenants.status), updated_at = now()", (tenant, login))


def uninstall(admin, tenant):
    as_tenant(admin, tenant, "UPDATE tenants SET status = 'deleting', updated_at = now() WHERE tenant_id = %s",
              (tenant,))


def backdate(admin, tenant, days):
    """Only an admin with triggers off can move the mark: the worker and the app cannot."""
    with admin.transaction():
        admin.execute("SET LOCAL session_replication_role = replica")
        admin.execute("UPDATE tenants SET deleting_since = now() - make_interval(days => %s) WHERE tenant_id = %s",
                      (days, tenant))


def since(admin, tenant):
    return admin.execute("SELECT status, deleting_since FROM tenants WHERE tenant_id = %s", (tenant,)).fetchone()


def seed(admin, tenant, repo):
    """A row in every tenant table."""
    as_tenant(admin, tenant, "INSERT INTO repos (tenant_id, repo_id, full_name) VALUES (%s, 1, %s)", (tenant, repo))
    as_tenant(admin, tenant, "INSERT INTO score_results (delivery_id, tenant_id, repo, pr_number, head_sha, "
                             "unranked_reason, scored_at) VALUES (%s, %s, %s, 1, 'abc', 'cold_start', now())",
              (f"d-{tenant}", tenant, repo))
    as_tenant(admin, tenant, "INSERT INTO explanations (delivery_id, tenant_id, repo, pr_number, model_version, "
                             "explains, method, reasons) VALUES (%s, %s, %s, 1, 'm/1/x', 'rank_score', 'lgb_tree_shap', "
                             "'[{\"text\": \"x\"}]')", (f"d-{tenant}", tenant, repo))
    as_tenant(admin, tenant, "INSERT INTO tenant_keys (tenant_id, wrapped_key, kek_name) VALUES (%s, 'k', 'kek')",
              (tenant,))
    as_tenant(admin, tenant, "INSERT INTO tenant_settings (tenant_id, config, updated_by) VALUES (%s, '{}', 'me')",
              (tenant,))
    as_tenant(admin, tenant, "INSERT INTO model_health (tenant_id, day, repo, model_name, model_version, status) "
                             "VALUES (%s, current_date, %s, 'm', 'm/1/x', 'ok')", (tenant, repo + "-old"))
    as_tenant(admin, tenant, "INSERT INTO mined_prs (tenant_id, repo, pr_number) VALUES (%s, %s, 1)", (tenant, repo))
    as_tenant(admin, tenant, "INSERT INTO outcome_prs (tenant_id, repo, pr_number) VALUES (%s, %s, 1)", (tenant, repo))
    as_tenant(admin, tenant, "INSERT INTO retrain_requests (tenant_id, repo, requested_by) VALUES (%s, %s, 'me')",
              (tenant, repo))
    as_tenant(admin, tenant, "INSERT INTO repo_settings (tenant_id, full_name, scope, config) "
                             "VALUES (%s, %s, 'repo', '{}')", (tenant, repo))
    admin.execute("INSERT INTO repo_backfills (tenant_id, repo_id, full_name) VALUES (%s, 1, %s) "
                  "ON CONFLICT DO NOTHING", (tenant, repo))
    admin.execute("INSERT INTO tenant_secrets (tenant_id, name, ciphertext, kek_name, updated_by) "
                  "VALUES (%s, 'llm_api_key', '\\x00', 'k', 'me') ON CONFLICT DO NOTHING", (tenant,))


def tenant_tables(admin):
    return [r[0] for r in admin.execute(
        "SELECT c.relname FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid "
        "JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r' "
        "AND a.attname = 'tenant_id' AND NOT a.attisdropped ORDER BY 1").fetchall()]


def rows(admin, tenant):
    return {t: admin.execute(f"SELECT count(*) FROM {t} WHERE tenant_id = %s", (tenant,)).fetchone()[0]
            for t in tenant_tables(admin)}


def test_every_table_with_a_tenant_id_cascades_from_tenants(admin):
    """A new tenant table without ON DELETE CASCADE (directly or through another tenant table) would survive the
    purge: this fails until it has one."""
    fks = admin.execute(
        "SELECT conrelid::regclass::text, confrelid::regclass::text FROM pg_constraint "
        "WHERE contype = 'f' AND confdeltype = 'c' AND 'tenant_id' = ANY (SELECT attname FROM pg_attribute "
        "WHERE attrelid = conrelid AND attnum = ANY (conkey))").fetchall()
    reached, grew = {"tenants"}, True
    while grew:
        new = {child for child, parent in fks if parent in reached} - reached
        reached |= new
        grew = bool(new)
    assert set(tenant_tables(admin)) - reached == set()


def test_deleting_since_follows_the_installation_events(admin):
    install(admin, "100")
    assert since(admin, "100") == ("active", None)
    uninstall(admin, "100")
    status, first = since(admin, "100")
    assert status == "deleting" and first is not None
    uninstall(admin, "100")                                   # a repeated event does not restart the 30 days
    assert since(admin, "100")[1] == first
    as_tenant(admin, "100", "UPDATE tenants SET deleting_since = now() + interval '1 year' WHERE tenant_id = '100'")
    assert since(admin, "100")[1] == first                    # riffle_app cannot move it
    install(admin, "100")                                     # installed again: deletion cancelled
    assert since(admin, "100") == ("active", None)


def test_the_purge_role_sees_and_deletes_only_tenants_due(admin, store):
    install(admin, "201", "fresh-org")
    seed(admin, "201", "fresh-org/app")
    uninstall(admin, "201")
    backdate(admin, "201", 29)
    assert "201" not in [t.tenant_id for t in store.due()]
    assert store.repos("201") == []                                         # not due: its repos are not readable
    store.conn.execute("SELECT set_config('app.tenant_id', '201', false)")   # no way around it
    assert store.repos("201") == []
    assert store.conn.execute("DELETE FROM tenants WHERE tenant_id = '201'").rowcount == 0
    assert store.conn.execute("SELECT count(*) FROM score_results").fetchone()[0] == 0
    store.conn.execute("SELECT set_config('app.tenant_id', '', false)")
    assert since(admin, "201")[0] == "deleting"


def test_apply_purges_a_tenant_due_from_every_table(admin, store):
    from pr_miner.purge import Purger
    install(admin, "301", "gone-org")
    seed(admin, "301", "gone-org/api")
    install(admin, "302", "kept-org")
    seed(admin, "302", "kept-org/api")
    uninstall(admin, "301")
    backdate(admin, "301", 31)
    assert all(n >= 1 for n in rows(admin, "301").values())
    assert [t.tenant_id for t in store.due() if t.tenant_id == "301"] == ["301"]
    assert store.repos("301") == ["gone-org/api", "gone-org/api-old"]      # repos, score_results and model_health

    out = Purger(store, None, None, None, apply=True).run()
    assert out.get("purged") == 1
    assert set(rows(admin, "301").values()) == {0} and since(admin, "301") is None
    assert all(n >= 1 for n in rows(admin, "302").values())                # the other tenant is untouched
    assert Purger(store, None, None, None, apply=True).run() == {}          # nothing left to do


def test_installed_again_within_30_days_is_never_due(admin, store):
    install(admin, "401")
    uninstall(admin, "401")
    backdate(admin, "401", 20)
    install(admin, "401")
    assert since(admin, "401") == ("active", None) and "401" not in [t.tenant_id for t in store.due()]


def test_a_reinstall_under_a_new_id_keeps_the_accounts_models(admin, store):
    install(admin, "501", "Twice-Org")
    uninstall(admin, "501")
    backdate(admin, "501", 40)
    t = next(t for t in store.due() if t.tenant_id == "501")
    assert store.account_in_use(t) is False
    install(admin, "502", "twice-org")                                      # GitHub gave the reinstall a new id
    assert store.account_in_use(t) is True


def test_a_tenant_installed_again_after_listing_is_kept(admin, store):
    from pr_miner.purge import Purger
    install(admin, "601")
    uninstall(admin, "601")
    backdate(admin, "601", 31)
    p = Purger(store, None, None, None, apply=True)
    t = next(t for t in store.due() if t.tenant_id == "601")
    install(admin, "601")                                                   # between the listing and the delete
    assert p.purge(t) == "kept" and since(admin, "601")[0] == "active"
