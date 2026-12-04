"""health.py (ADR 0037): per tenant and repo, drift of the predicted outcomes, live skill and calibration on the
outcomes the labeller wrote, the status, the retrain decision, and the MLflow tags promote.py acts on. Fakes for
Postgres and MLflow; with HEALTH_TEST_DATABASE_URL set (an admin of an empty database), also the Store on a real
Postgres with the real migrations and row-level security:

    docker run -d --name pg -e POSTGRES_PASSWORD=pw -p 5432:5432 postgres:17
    HEALTH_TEST_DATABASE_URL=postgresql://postgres:pw@localhost:5432/postgres python -m pytest pipelines/training/tests
"""
import json
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest

np = pytest.importorskip("numpy")
pd = pytest.importorskip("pandas")

ROOT = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(ROOT / "pipelines" / "training" / "outcome"), str(ROOT / "pipelines" / "training")]
import health as H  # noqa: E402
import lifecycle as L  # noqa: E402

NOW = datetime(2026, 12, 1, 5, 0, tzinfo=timezone.utc)
G = H.GLOBAL_MODEL


def scores(repo, version, n, start_days, end_days, p_clean=0.5, outcome="lands_clean", seed=0, spread=0.1):
    """n first scores spread between start_days and end_days ago."""
    rng = np.random.default_rng(seed)
    at = [NOW - timedelta(days=float(d)) for d in rng.uniform(end_days, start_days, n)]
    pc = np.clip(rng.normal(p_clean, spread, n), 0.02, 0.96)
    pr = (1 - pc) * 0.4
    return pd.DataFrame({"repo": repo, "pr_number": rng.integers(1, 10 ** 6, n), "model_version": version,
                         "scored_at": at, "p_lands_clean": pc, "p_lands_after_rework": pr,
                         "p_goes_nowhere": 1 - pc - pr, "outcome": outcome})


def window():
    return H.Window(now=NOW, drift=dict(L.DRIFT_DEFAULTS), lifecycle=L.settings()[0])


def test_a_stable_repo_is_ok_and_a_shifted_one_drifts():
    ref = scores("o/a", "m/1/seen_repos", 400, 97, 7, p_clean=0.5, seed=1)
    same = scores("o/a", "m/1/seen_repos", 200, 7, 0, p_clean=0.5, seed=2)
    moved = scores("o/a", "m/1/seen_repos", 200, 7, 0, p_clean=0.8, seed=3)
    ok = H.measure_repo("o/a", pd.concat([ref, same]).assign(outcome=None), None, window(), [])
    drift = H.measure_repo("o/a", pd.concat([ref, moved]).assign(outcome=None), None, window(), [])
    assert ok.row["prediction_psi"] < 0.1 and ok.row["status"] == "ok"
    assert drift.row["prediction_psi"] >= 0.2 and drift.row["status"] == "drift"
    assert drift.row["n_window"] == 200 and drift.row["n_reference"] == 400


def test_too_few_prs_is_insufficient_data_not_ok():
    few = pd.concat([scores("o/a", "m/1/seen_repos", 20, 97, 7), scores("o/a", "m/1/seen_repos", 20, 7, 0)])
    m = H.measure_repo("o/a", few.assign(outcome=None), None, window(), [])
    assert m.row["prediction_psi"] is None and m.row["status"] == "insufficient_data"
    assert m.row["live_skill"] is None and m.row["n_outcomes"] == 0


def test_live_skill_and_calibration_use_known_outcomes_of_the_serving_version_only():
    s = outcomes_like(scores("o/a", "m/2/seen_repos", 300, 10, 0, seed=5, spread=0.25), 4)
    s.loc[:49, "outcome"] = None                                         # not settled yet: left out
    old = scores("o/a", "m/1/seen_repos", 100, 13, 11, seed=6).assign(outcome="goes_nowhere")
    m = H.measure_repo("o/a", pd.concat([old, s], ignore_index=True), None, window(), [], validation_skill=0.3)
    assert m.row["model_version"] == "m/2/seen_repos" and m.row["n_outcomes"] == 250
    assert m.row["live_skill"] > 0 and 0 <= m.row["live_calibration_error"] < 0.2
    assert m.row["validation_skill"] == 0.3 and len(m.live_y) == 250


def test_feature_psi_lists_the_inputs_that_moved():
    rng = np.random.default_rng(7)
    made = [NOW - timedelta(days=float(d)) for d in np.r_[rng.uniform(7, 97, 300), rng.uniform(0, 7, 100)]]
    f = pd.DataFrame({"created_at": made, "LA": np.r_[rng.normal(50, 10, 300), rng.normal(150, 10, 100)],
                      "title_len": rng.normal(40, 5, 400)})
    s = pd.concat([scores("o/a", "m/1/seen_repos", 300, 97, 7), scores("o/a", "m/1/seen_repos", 100, 7, 0)])
    m = H.measure_repo("o/a", s, f, window(), ["LA", "title_len", "missing_col"])
    assert list(m.row["feature_psi"]) == ["LA", "title_len"] and m.row["feature_psi"]["LA"] > 1
    assert m.row["max_feature_psi"] == m.row["feature_psi"]["LA"] and m.row["status"] == "warn"


class FakeStore:
    def __init__(self, tenants):
        self.data, self.written = tenants, {}

    def tenants(self):
        return list(self.data)

    def settings(self, t):
        return self.data[t].get("rules", {}), self.data[t].get("config", {})

    def repo_models(self, t):
        return self.data[t].get("pro", False)

    def first_scores(self, t, since):
        return self.data[t]["scores"]

    def mined(self, t, since):
        return pd.DataFrame()

    def new_outcomes(self, t, repo, since):
        return self.data[t].get("new_outcomes", 0)

    def write(self, t, day, rows):
        self.written[(t, day)] = rows


class FakeClient:
    def __init__(self, versions):
        self.versions, self.version_tags, self.model_tags = versions, {}, {}

    def get_model_version(self, name, version):
        return SimpleNamespace(tags=self.versions.get((name, str(version)), {}))

    def search_model_versions(self, filt, max_results):
        name = filt.split("'")[1]
        return [SimpleNamespace(creation_timestamp=v["created_ms"]) for (n, _), v in self.versions.items()
                if n == name and "created_ms" in v]

    def set_model_version_tag(self, name, version, k, v):
        self.version_tags.setdefault((name, str(version)), {})[k] = v

    def set_registered_model_tag(self, name, k, v):
        self.model_tags.setdefault(name, {})[k] = v


def outcomes_like(s, seed):
    """Outcomes drawn from the scores' own probabilities: an honest model."""
    rng = np.random.default_rng(seed)
    P = s[list(H.PROB)].to_numpy(float)
    return s.assign(outcome=[L.CLASSES[rng.choice(3, p=p / p.sum())] for p in P])


def test_run_writes_rows_tags_versions_and_decides_retrains():
    own = L.model_name("acme/pay")
    repo_scores = outcomes_like(pd.concat([scores("acme/pay", f"{own}/3/seen_repos", 400, 97, 7, seed=8),
                                           scores("acme/pay", f"{own}/3/seen_repos", 300, 7, 0, p_clean=0.85,
                                                  seed=9)]), 10)
    global_scores = outcomes_like(scores("beta/web", f"{G}/5/new_repos", 300, 14, 0, seed=11), 12)
    store = FakeStore({"1": {"scores": repo_scores, "pro": True, "new_outcomes": 10,
                             "rules": {"model": {"lifecycle": {"auto_rollback": {"min_outcomes": 100}}}}},
                       "2": {"scores": global_scores},
                       "3": {"scores": global_scores.iloc[:0]}})
    created = (NOW - timedelta(days=3)).timestamp() * 1000
    client = FakeClient({(own, "3"): {"seen_repos_val_skill": "0.9", "created_ms": created},
                         (G, "5"): {"new_repos_val_skill": "0.2"}})
    out = H.run(store, H.Registry(client), do_apply=True, now=NOW)

    (row,) = store.written[("1", NOW.date())]
    assert row["status"] == "drift" and row["retrain_reason"] == "drift"     # drifted, trained 3 days ago
    assert row["rollback_reason"].startswith("live skill")                    # far below the 0.9 it validated at
    assert client.version_tags[(own, "3")]["live_outcomes"] == str(row["n_outcomes"])
    assert json.loads(client.model_tags[own][H.POLICY_TAG])["auto_rollback"]["min_outcomes"] == 100

    (g,) = store.written[("2", NOW.date())]
    assert g["model_name"] == G and g["rollback_reason"] is None and g["retrain_reason"] is None  # free tenant
    assert client.version_tags[(G, "5")]["live_outcomes"] == "300"           # pooled over tenants
    assert ("3", NOW.date()) not in store.written and out["3"] == []


def test_without_apply_nothing_is_written():
    store = FakeStore({"1": {"scores": scores("o/a", f"{G}/1/seen_repos", 100, 30, 0)}})
    client = FakeClient({})
    out = H.run(store, H.Registry(client), do_apply=False, now=NOW)
    assert out["1"] and not store.written and not client.version_tags and not client.model_tags


def test_top_features_come_from_the_shap_report():
    names = H.top_features()
    assert len(names) == H.N_FEATURES and names[0] == "ah_merged"
    assert H.top_features("/nonexistent.csv") == []


# ---- on Postgres, with the migrations and row-level security

URL = os.environ.get("HEALTH_TEST_DATABASE_URL")
MIGRATIONS = sorted((ROOT / "infra" / "db" / "migrations").glob("*.sql"))


@pytest.fixture(scope="module")
def db():
    if not URL:
        pytest.skip("set HEALTH_TEST_DATABASE_URL to run against Postgres")
    psycopg = pytest.importorskip("psycopg")
    from psycopg.conninfo import make_conninfo

    with psycopg.connect(URL, autocommit=True) as c:
        c.execute("DROP SCHEMA public CASCADE; CREATE SCHEMA public")
        c.execute("DROP ROLE IF EXISTS health_job_test; DROP ROLE IF EXISTS health_app_test")
        for m in MIGRATIONS:
            c.execute(m.read_text().split("-- migrate:down")[0].replace("-- migrate:up", ""))
        c.execute("CREATE ROLE health_job_test LOGIN PASSWORD 'pw' IN ROLE riffle_app, riffle_lifecycle")
        c.execute("CREATE ROLE health_app_test LOGIN PASSWORD 'pw' IN ROLE riffle_app")
        c.execute("INSERT INTO tenants (tenant_id, account_login, account_type, plan) VALUES "
                  "('7', 'acme', 'Organization', 'pro'), ('8', 'beta', 'User', 'free')")
        c.execute("INSERT INTO tenants (tenant_id, account_login, account_type, status) VALUES "
                  "('9', 'gone', 'User', 'suspended')")
        for t, repo in (("7", "acme/pay"), ("8", "beta/web")):
            c.execute("SELECT set_config('app.tenant_id', %s, false)", (t,))
            for n in range(1, 4):
                c.execute("INSERT INTO score_results (delivery_id, tenant_id, repo, pr_number, head_sha, rank_band, "
                          "model_version, rank_score, p_lands_clean, p_lands_after_rework, p_goes_nowhere, "
                          "scored_at) VALUES (%s, %s, %s, %s, 'abc', 'standard', 'riffle-outcome-setup-g/1/new_repos',"
                          " 0.5, 0.6, 0.3, 0.1, now() - make_interval(days => %s))",
                          (f"{t}-{n}", t, repo, n, n))
                c.execute("INSERT INTO score_results (delivery_id, tenant_id, repo, pr_number, head_sha, rank_band, "
                          "model_version, rank_score, p_lands_clean, p_lands_after_rework, p_goes_nowhere, "
                          "scored_at) VALUES (%s, %s, %s, %s, 'def', 'standard', 'riffle-outcome-setup-g/2/new_repos',"
                          " 0.9, 0.9, 0.05, 0.05, now())", (f"{t}-{n}-again", t, repo, n))
            c.execute('INSERT INTO mined_prs ("tenant_id", "repo", "pr_number", "outcome_3class", "created_at", '
                      '"closed_at") VALUES (%s, %s, 1, \'lands_clean\', now() - interval \'2 days\', now())', (t, repo))
        c.execute("SELECT set_config('app.tenant_id', '7', false)")
        # As the dashboard saves config (ADR 0036), then the lifecycle rules beside it (20261208000001).
        c.execute("""INSERT INTO tenant_settings (tenant_id, config, updated_by) VALUES ('7',
                     '{"schema_version": "5.2", "monitoring": {"drift": {"threshold": 0.3}}}', 'octocat')""")
        c.execute("""UPDATE tenant_settings SET rules = '{"model": {"lifecycle": {"retrain": {"schedule": "daily"}}}}'
                     WHERE tenant_id = '7'""")
    return {"job": make_conninfo(URL, user="health_job_test", password="pw"),
            "app": make_conninfo(URL, user="health_app_test", password="pw")}


def test_the_job_lists_only_active_tenants_and_a_plain_service_none(db):
    assert H.Store(db["job"]).tenants() == ["7", "8"]
    assert H.Store(db["app"]).tenants() == []


def test_the_store_reads_one_tenant_at_a_time(db):
    s = H.Store(db["job"])
    first = s.first_scores("7", datetime.now(timezone.utc) - timedelta(days=30))
    assert sorted(first["pr_number"]) == [1, 2, 3] and set(first["repo"]) == {"acme/pay"}
    assert (first["model_version"] == "riffle-outcome-setup-g/1/new_repos").all()      # the first score, not the rescore
    assert first.set_index("pr_number").loc[1, "outcome"] == "lands_clean"
    assert first.set_index("pr_number")["outcome"].iloc[1:].isna().all()
    rules, config = s.settings("7")
    assert rules["model"]["lifecycle"]["retrain"]["schedule"] == "daily" and s.settings("8") == ({}, {})
    assert L.settings(rules, config)[1]["threshold"] == 0.3
    assert s.repo_models("7") and not s.repo_models("8")
    assert s.new_outcomes("7", "acme/pay", None) == 1 and s.new_outcomes("7", "beta/web", None) == 0


def test_rows_are_written_under_the_tenant_and_replaced_on_a_rerun(db):
    import psycopg

    s = H.Store(db["job"])
    row = {"repo": "acme/pay", "model_name": G, "model_version": f"{G}/1/new_repos", "status": "insufficient_data",
           "reasons": ["not enough"], "window_days": 7, "reference_days": 90, "n_window": 3, "n_reference": 0,
           "prediction_psi": None, "max_feature_psi": None, "feature_psi": None, "outcome_window_days": 14,
           "n_outcomes": 1, "live_skill": None, "live_brier": 0.1, "live_calibration_error": 0.2,
           "validation_skill": None, "retrain_reason": None, "rollback_reason": None}
    s.write("7", NOW.date(), [row])
    s.write("7", NOW.date(), [{**row, "status": "ok", "feature_psi": {"LA": 0.3}, "retrain_reason": "schedule"}])
    with psycopg.connect(db["job"]) as c:
        c.execute("SELECT set_config('app.tenant_id', '7', true)")
        got = c.execute("SELECT status, feature_psi, retrain_reason FROM model_health").fetchall()
        assert got == [("ok", {"LA": 0.3}, "schedule")]
    with psycopg.connect(db["job"]) as c:
        c.execute("SELECT set_config('app.tenant_id', '8', true)")
        assert c.execute("SELECT count(*) FROM model_health").fetchone()[0] == 0
    with pytest.raises(psycopg.errors.InsufficientPrivilege):           # another tenant's row: refused
        _write_as("8", "7", db["job"])


def _write_as(session_tenant, row_tenant, dsn):
    import psycopg

    with psycopg.connect(dsn) as c:
        c.execute("SELECT set_config('app.tenant_id', %s, true)", (session_tenant,))
        c.execute("INSERT INTO model_health (tenant_id, day, repo, model_name, model_version, status) "
                  "VALUES (%s, current_date, 'x/y', 'm', 'm/1/b', 'ok')", (row_tenant,))
