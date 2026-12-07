"""explanations and tenants.ai_review on a real Postgres with the real migrations, as a riffle_app login (row-level
security on). Skipped unless EXPLAINER_TEST_DATABASE_URL points at an empty database as an admin:

    docker run -d --name pg -e POSTGRES_PASSWORD=pw -p 5432:5432 postgres:17
    EXPLAINER_TEST_DATABASE_URL=postgresql://postgres:pw@localhost:5432/postgres python -m pytest tests
"""
import json
import os

import pytest

from conftest import REASONS, ROOT
from explainer import store

URL = os.environ.get("EXPLAINER_TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not URL, reason="set EXPLAINER_TEST_DATABASE_URL to run against Postgres")
MIGRATIONS = sorted((ROOT / "infra" / "db" / "migrations").glob("*.sql"))


@pytest.fixture(scope="module")
def db():
    import psycopg
    from psycopg.conninfo import make_conninfo
    with psycopg.connect(URL, autocommit=True) as c:
        c.execute("DROP SCHEMA public CASCADE; CREATE SCHEMA public")
        c.execute("DROP ROLE IF EXISTS explainer_test")
        for m in MIGRATIONS:
            c.execute(m.read_text().split("-- migrate:down")[0].replace("-- migrate:up", ""))
        c.execute("CREATE ROLE explainer_test LOGIN PASSWORD 'pw' IN ROLE riffle_app")
        c.execute("INSERT INTO tenants (tenant_id, account_login, account_type, ai_review) VALUES "
                  "('48213', 'acme-corp', 'Organization', true), ('99', 'other', 'User', DEFAULT)")
        c.execute("""INSERT INTO score_results (delivery_id, tenant_id, repo, pr_number, head_sha, rank_score,
                     rank_band, model_version, scored_at) VALUES
                     ('d-1', '48213', 'acme-corp/payments', 42, 'abc', 0.6, 'standard', 'm/1/new_repos', now())""")
        c.execute("""INSERT INTO explanations (delivery_id, tenant_id, repo, pr_number, model_version, explains,
                     method, reasons) VALUES ('d-1', '48213', 'acme-corp/payments', 42, 'm/1/new_repos', 'rank_score',
                     'lgb_tree_shap', %s)""", (json.dumps(REASONS),))
    yield store.Store(make_conninfo(URL, user="explainer_test", password="pw"))


def test_the_opt_in_is_off_by_default(db):
    assert db.opted_in("48213") is True
    assert db.opted_in("99") is False
    assert db.opted_in("12345") is False                     # no tenants row


def test_a_summary_is_written_once_and_only_for_its_tenant(db):
    row = db.explanation("48213", "d-1")
    assert row["reasons"] == REASONS and row["llm_summary"] is None
    assert row["attribution"] is None and row["rank_band"] == "standard"  # written before the attribution (ADR 0035)
    assert db.explanation("99", "d-1") is None
    assert db.save_summary("99", "d-1", "s", ["c"], "m") is None          # row-level security: not visible
    assert db.save_summary("99", "d-1", "s", ["c"], "m", overwrite=True) is None
    first = db.save_summary("48213", "d-1", "Lands rarely.", ["Check tests"], "claude-sonnet-5-5")
    assert first is not None
    assert db.save_summary("48213", "d-1", "again", [], "m") is None      # not overwritten without regenerate
    row = db.explanation("48213", "d-1")
    assert row["llm_summary"] == "Lands rarely." and row["llm_checklist"] == ["Check tests"]
    assert row["llm_at"] == first


def test_regenerate_replaces_the_summary(db):
    assert db.save_summary("48213", "d-1", "Second take.", [], "m2", overwrite=True) is not None
    row = db.explanation("48213", "d-1")
    assert (row["llm_summary"], row["llm_model"]) == ("Second take.", "m2")


class FakeKms:
    def __init__(self):
        self.calls = []

    def decrypt(self, tenant_id, kek_name, ciphertext):
        self.calls.append((tenant_id, kek_name, ciphertext))
        return "sk-" + ciphertext.decode()


def test_an_accounts_own_endpoint_is_read_under_row_level_security(db):
    import psycopg
    kms = FakeKms()
    s = store.Store(db.conninfo, kms=kms)
    assert s.own_llm("48213") is None                                   # no settings: the installation's model
    with psycopg.connect(URL, autocommit=True) as c:
        c.execute("""INSERT INTO tenant_settings (tenant_id, config, rules, updated_by) VALUES ('48213', '{}',
                     '{"model": {"enrichment": {"enabled": false, "llm_provider": "own",
                       "llm_endpoint": "https://llm.example/v1", "llm_model": "acme-model"}}}', 'octocat')
                     ON CONFLICT (tenant_id) DO UPDATE SET rules = EXCLUDED.rules""")
    with pytest.raises(LookupError):                                    # own endpoint chosen, no key: no fallback
        s.own_llm("48213")
    with psycopg.connect(URL, autocommit=True) as c:
        c.execute("""INSERT INTO tenant_secrets (tenant_id, name, ciphertext, kek_name, updated_by)
                     VALUES ('48213', 'llm_api_key', 'abc', 'projects/p/keys/k', 'octocat')""")
    own = s.own_llm("48213")
    assert (own.endpoint, own.model, own.api_key) == ("https://llm.example/v1", "acme-model", "sk-abc")
    assert kms.calls == [("48213", "projects/p/keys/k", b"abc")]
    assert s.own_llm("99") is None                                       # another tenant sees neither row
