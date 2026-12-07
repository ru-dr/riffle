"""score_results on a real Postgres with the real migrations, connected as a riffle_app login like the scorer in the
cluster (row-level security on). Skipped unless SCORER_TEST_DATABASE_URL points at an empty database as an admin:

    docker run -d --name pg -e POSTGRES_PASSWORD=pw -p 5432:5432 postgres:17
    SCORER_TEST_DATABASE_URL=postgresql://postgres:pw@localhost:5432/postgres python -m pytest tests
"""
import json
import os

import pytest

from conftest import ROOT, FakePublisher, FakeHistory
from scorer import models, predict, scoring, store

URL = os.environ.get("SCORER_TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not URL, reason="set SCORER_TEST_DATABASE_URL to run against Postgres")
MIGRATIONS = sorted((ROOT / "infra" / "db" / "migrations").glob("*.sql"))


@pytest.fixture(scope="module")
def db():
    import psycopg
    from psycopg.conninfo import conninfo_to_dict, make_conninfo
    with psycopg.connect(URL, autocommit=True) as c:
        c.execute("DROP SCHEMA public CASCADE; CREATE SCHEMA public")
        c.execute("DROP ROLE IF EXISTS scorer_test")
        for m in MIGRATIONS:
            c.execute(m.read_text().split("-- migrate:down")[0].replace("-- migrate:up", ""))
        c.execute("CREATE ROLE scorer_test LOGIN PASSWORD 'pw' IN ROLE riffle_app")
        c.execute("INSERT INTO tenants (tenant_id, account_login, account_type) VALUES "
                  "('48213', 'acme-corp', 'Organization'), ('99', 'other', 'User')")
    yield store.Store(make_conninfo(URL, user="scorer_test", password="pw"))


def test_a_scored_pr_is_stored_once_and_read_back(db, message, tiny_model_dir):
    loaded = models.Loaded("riffle-outcome-setup-g/7/new_repos", "7", predict.Variant(tiny_model_dir), "7.2.2")
    pub = FakePublisher()
    one = type("M", (), {"current": loaded, "for_repo": lambda self, r, g=None: loaded})()
    s = scoring.Scorer(models=one, history=FakeHistory(), store=db, publisher=pub, contracts=scoring.Contracts())
    assert s.handle(json.dumps(message).encode()) == "ranked"
    first = pub.sent[0][1]
    assert len(pub.sent[1][1]["features"]) == 161                     # the inputs go to the score log
    pub.sent.clear()
    assert s.handle(json.dumps(message).encode()) == "duplicate"      # read back from Postgres and republished
    assert [t for t, _, _ in pub.sent] == ["score-results"] and pub.sent[0][1] == first
    # ...and are never stored in Postgres (ADR 0024).
    assert db._run("48213", lambda c: c.execute("SELECT features FROM score_results WHERE delivery_id = %s",
                                                (message["delivery_id"],)).fetchone()[0]) is None


def test_unranked_rows_meet_the_tables_rule(db, message):
    msg = {**message, "delivery_id": "unranked-1"}
    none = type("M", (), {"current": None, "for_repo": lambda self, r, g=None: None})()
    s = scoring.Scorer(models=none, history=FakeHistory(), store=db, publisher=FakePublisher(),
                       contracts=scoring.Contracts())
    assert s.handle(json.dumps(msg).encode()) == "model_unavailable"
    assert db.get("48213", "unranked-1")["unranked_reason"] == "model_unavailable"


def test_a_ranked_score_gets_its_explanation_under_row_level_security(db, message, tiny_model_dir):
    import psycopg
    from scorer import explain
    loaded = models.Loaded("riffle-outcome-setup-g/7/new_repos", "7", predict.Variant(tiny_model_dir), "7.2.2")
    one = type("M", (), {"current": loaded, "for_repo": lambda self, r, g=None: loaded})()
    msg = {**message, "delivery_id": "explained-1"}
    s = scoring.Scorer(models=one, history=FakeHistory(), store=db, publisher=FakePublisher(),
                       contracts=scoring.Contracts(), explainer=explain.Explainer(db))
    assert s.handle(json.dumps(msg).encode()) == "ranked"
    sql = "SELECT model_version, reasons, llm_summary, ai_review FROM explanations JOIN tenants USING (tenant_id) " \
          "WHERE delivery_id = %s"
    version, reasons, summary, ai_review = db._run("48213", lambda c: c.execute(sql, ("explained-1",)).fetchone())
    assert version == loaded.model_version and 1 <= len(reasons) <= explain.TOP_K and summary is None
    assert ai_review is False                                           # the AI summary is opt-in, off by default
    attribution = db._run("48213", lambda c: c.execute("SELECT attribution FROM explanations WHERE delivery_id = %s",
                                                       ("explained-1",)).fetchone()[0])
    stored = db.get("48213", "explained-1")
    assert attribution["final"]["rank"] == pytest.approx(stored["rank_score"], abs=1e-6)    # the full picture (ADR 0035)
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        db._run("48213", lambda c: c.execute("UPDATE explanations SET attribution = '{}' WHERE delivery_id = %s",
                                             ("explained-1",)))
    assert db._run("99", lambda c: c.execute(sql, ("explained-1",)).fetchone()) is None
    # A service login may fill in only the llm_* columns, never rewrite the reasons.
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        db._run("48213", lambda c: c.execute("UPDATE explanations SET reasons = '[]' WHERE delivery_id = %s",
                                             ("explained-1",)))
    n = db._run("48213", lambda c: c.execute(
        "UPDATE explanations SET llm_summary = 's', llm_model = 'm', llm_at = now() WHERE delivery_id = %s",
        ("explained-1",)).rowcount)
    assert n == 1


def test_another_tenant_sees_nothing(db, message):
    assert db.get("99", message["delivery_id"]) is None
    assert db.recent_rank_scores("99", message["repo"], 1, "merge_first", 90, 100) == []


def test_recent_scores_are_the_latest_per_other_pr(db, message):
    base = scoring.base_record(message, "2026-11-27T12:00:00Z")
    for i, (pr, score) in enumerate([(50, 0.2), (50, 0.4), (51, 0.9)]):
        db.insert({**base, "delivery_id": f"r{i}", "pr_number": pr, "rank_score": score, "rank_band": "standard",
                   "model_version": "m", "scored_at": f"2026-11-27T12:00:0{i}Z"})
    got = db.recent_rank_scores("48213", message["repo"], 51, "merge_first", 36500, 100)
    assert 0.4 in got and 0.2 not in got and 0.9 not in got     # PR 50's latest only; PR 51 is the one being scored


# ---- history from mined_prs (ADR 0029): the tenant's rows and the public corpus, never another tenant's

def insert_mined(admin, row, tenant):
    cols = ", ".join(f'"{c}"' for c in ["tenant_id", *row])
    admin.execute(f"INSERT INTO mined_prs ({cols}) VALUES ({', '.join(['%s'] * (len(row) + 1))})",
                  [tenant, *row.values()])


@pytest.fixture(scope="module")
def mined(db):
    import psycopg
    import pandas as pd
    from conftest import FIXTURE
    opened = pd.Timestamp.now(tz="UTC") - pd.Timedelta(days=40)
    base = json.loads(FIXTURE.read_text(encoding="utf-8"))["row"]
    with psycopg.connect(URL, autocommit=True) as admin:
        for i, (tenant, outcome) in enumerate([("48213", "lands_clean"), ("48213", "lands_after_rework"),
                                               (None, "goes_nowhere"), ("99", "lands_clean")]):
            r = {**base, "pr_number": 10 + i, "head_sha": f"{i + 1:040x}", "outcome_3class": outcome,
                 "created_at": (opened - pd.Timedelta(days=30 - i)).isoformat(),
                 "closed_at": (opened - pd.Timedelta(days=20 - i)).isoformat()}
            insert_mined(admin, r, tenant)
        # the same PR in the corpus and in the tenant's rows: the tenant's wins
        insert_mined(admin, {**base, "pr_number": 10, "outcome_3class": "goes_nowhere",
                             "created_at": (opened - pd.Timedelta(days=30)).isoformat()}, None)
    return opened


def test_history_is_the_tenants_rows_and_the_corpus_never_another_tenants(db, message, mined):
    from scorer import history
    h = history.HistoryStore(db).rows("48213", message["repo"])
    assert sorted(h["pr_number"]) == [10, 11, 12]                        # 13 belongs to tenant 99
    assert h.set_index("pr_number").loc[10, "outcome_3class"] == "lands_clean"    # tenant row over the corpus
    assert "mined_pr_id" not in h and h.loc[0, "LA"] == message["row"]["LA"]      # mixed-case names kept
    assert sorted(history.HistoryStore(db).rows("99", message["repo"])["pr_number"]) == [10, 12, 13]


def test_a_pr_is_scored_with_its_history_from_postgres(db, message, mined, tiny_model_dir):
    import pandas as pd
    from scorer import history
    loaded = models.Loaded("riffle-outcome-setup-g/7/new_repos", "7", predict.Variant(tiny_model_dir), "7.2.2")
    pub = FakePublisher()
    one = type("M", (), {"current": loaded, "for_repo": lambda self, r, g=None: loaded})()
    msg = {**message, "delivery_id": "with-history",
           "row": {**message["row"], "created_at": mined.isoformat()}}
    s = scoring.Scorer(models=one, history=history.HistoryStore(db), store=db, publisher=pub,
                       contracts=scoring.Contracts())
    assert s.handle(json.dumps(msg).encode()) == "ranked"
    features = pub.sent[1][1]["features"]
    assert features["ah_n"] == 3 and features["ah_merged"] == 2      # PRs 10, 11 (tenant) and 12 (corpus)


# ---- plans (migration 20261204000001): read as the tenant through plan_entitlements

def test_a_tenants_plan_and_its_ranked_repos_come_from_postgres(db):
    import psycopg
    from scorer import plans
    with psycopg.connect(URL, autocommit=True) as admin:
        for i in range(7):
            admin.execute("INSERT INTO repos (tenant_id, repo_id, full_name, added_at) "
                          "VALUES ('99', %s, %s, now() - make_interval(days => %s))", (i, f"other/r{i}", 10 - i))
    free = plans.PlanStore(db, cache_seconds=0).get("99")
    assert free.plan == "free" and not free.repo_model and free.max_repos == 5
    assert free.ranked_repos == tuple(f"other/r{i}" for i in range(5))           # the 5 earliest added
    assert free.ranks("other/r4") and not free.ranks("other/r5")
    with psycopg.connect(URL, autocommit=True) as admin:
        admin.execute("UPDATE tenants SET plan = 'pro' WHERE tenant_id = '99'")
        with pytest.raises(psycopg.errors.CheckViolation):
            admin.execute("UPDATE tenants SET plan = 'enterprise' WHERE tenant_id = '99'")
    try:
        pro = plans.PlanStore(db, cache_seconds=0).get("99")
        assert pro.plan == "pro" and pro.repo_model and pro.max_repos is None and pro.ranks("other/r6")
    finally:
        with psycopg.connect(URL, autocommit=True) as admin:
            admin.execute("UPDATE tenants SET plan = 'free' WHERE tenant_id = '99'")


def test_a_tenant_with_no_row_is_on_free(db):
    from scorer import plans
    p = plans.PlanStore(db, cache_seconds=0).get("123456")
    assert p.plan == "free" and p.max_repos == 5 and p.ranked_repos == ()


# ---- settings (migration 20261207000001, ADR 0036): the tenant's own row, its repos turned off

def test_a_tenants_settings_and_repos_turned_off_come_from_postgres(db):
    import psycopg
    from scorer import plans, settings
    validator = settings.org_config_validator(ROOT / "contracts")
    assert settings.SettingsStore(db, validator, cache_seconds=0).get("99") == settings.DEFAULTS
    conf = {"schema_version": "5.1", "ranking": {"mode": "risk_first"},
            "rank_bands": {"percentile": {"senior_recommended_top_fraction": 0.1,
                                          "review_first_top_fraction": 0.3}, "min_scored_prs": 30}}
    with psycopg.connect(URL, autocommit=True) as admin:
        admin.execute("INSERT INTO repos (tenant_id, repo_id, full_name, added_at) VALUES "
                      "('99', 100, 'other/first', now() - interval '30 days')")
        admin.execute("UPDATE repos SET enabled = false WHERE tenant_id = '99' AND full_name = 'other/first'")
        admin.execute("INSERT INTO tenant_settings (tenant_id, config, updated_by) VALUES ('99', %s, 'octocat')",
                      (json.dumps(conf),))
    try:
        got = settings.SettingsStore(db, validator, cache_seconds=0).get("99")
        assert (got.rank_mode, got.senior_top, got.review_top, got.min_scores) == ("risk_first", 0.1, 0.3, 30)
        assert not got.enabled("other/first") and got.enabled("other/r0")
        # Another tenant sees neither the row nor the repo switch.
        assert settings.SettingsStore(db, validator, cache_seconds=0).get("48213") == settings.DEFAULTS
        # A repo turned off frees its place in the free plan's ranked repos.
        free = plans.PlanStore(db, cache_seconds=0).get("99")
        assert "other/first" not in free.ranked_repos and free.ranks("other/r4")
    finally:
        with psycopg.connect(URL, autocommit=True) as admin:
            admin.execute("DELETE FROM tenant_settings WHERE tenant_id = '99'")
            admin.execute("DELETE FROM repos WHERE tenant_id = '99' AND repo_id = 100")


def test_riffle_yml_files_merge_per_repo_from_postgres(db):
    import psycopg
    from scorer import settings
    validator = settings.org_config_validator(ROOT / "contracts")
    org = {"schema_version": "5.2", "ranking": {"mode": "risk_first"}}
    repo = {"schema_version": "5.2", "rank_bands": {"min_scored_prs": 50}}
    with psycopg.connect(URL, autocommit=True) as admin:
        admin.execute("INSERT INTO repo_settings (tenant_id, full_name, scope, config, file_sha) VALUES "
                      "('99', 'other/.github', 'org', %s, 'a'), ('99', 'other/r1', 'repo', %s, 'b')",
                      (json.dumps(org), json.dumps(repo)))
        admin.execute("INSERT INTO repo_settings (tenant_id, full_name, scope, file_sha, error) VALUES "
                      "('99', 'other/r2', 'repo', 'c', 'not valid YAML')")
    try:
        st = settings.SettingsStore(db, validator, cache_seconds=0)
        r1, r2 = st.get("99", "other/r1"), st.get("99", "other/r2")
        assert (r1.rank_mode, r1.min_scores) == ("risk_first", 50)
        assert (r2.rank_mode, r2.min_scores) == ("risk_first", 20)       # an invalid file with no valid one yet
        # Another tenant does not see them.
        assert settings.SettingsStore(db, validator, cache_seconds=0).get("48213", "other/r1") == settings.DEFAULTS
    finally:
        with psycopg.connect(URL, autocommit=True) as admin:
            admin.execute("DELETE FROM repo_settings WHERE tenant_id = '99'")
