"""The trainer without Postgres, MLflow or boosters: fakes stand in for all three."""
from __future__ import annotations

import os
import sys

import numpy as np
import pandas as pd
import pytest

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path[:0] = [HERE, os.path.join(ROOT, "services", "scorer"), os.path.join(ROOT, "pipelines", "training")]

from riffle_trainer import db as db_module  # noqa: E402
from riffle_trainer import publish  # noqa: E402
from riffle_trainer.db import Database, table_name  # noqa: E402
from riffle_trainer.jobs import Trainer  # noqa: E402


def mined(n=600, repos=("o/a", "o/b", "o/c"), start="2024-01-01"):
    """A table shaped like the miner's output: enough columns for build_features and the targets."""
    rng = np.random.default_rng(0)
    created = pd.Timestamp(start, tz="UTC") + pd.to_timedelta(np.sort(rng.uniform(0, 700, n)), unit="D")
    outcome = rng.choice(["lands_clean", "lands_after_rework", "goes_nowhere"], n, p=[0.4, 0.25, 0.35])
    return pd.DataFrame({
        "repo": rng.choice(repos, n), "pr_number": np.arange(1, n + 1),
        "head_sha": [f"{i:040x}" for i in range(n)],
        "author_email": rng.choice([f"u{i}@e.com" for i in range(40)], n),
        "created_at": created, "closed_at": created + pd.to_timedelta(rng.exponential(6, n), unit="D"),
        "observed_through": pd.Timestamp("2026-11-01", tz="UTC"),
        "outcome_3class": outcome,
        "nowhere_reason": np.where(outcome == "goes_nowhere",
                                   rng.choice(["abandoned", "duplicate", "unwanted", "ci_technical", "unknown"], n),
                                   None),
        "open_snapshot": rng.choice(["exact", "recovered"], n, p=[0.85, 0.15]),
        "author_is_bot": False, "author_confirmed_maintainer": rng.random(n) < 0.1,
        "head_from_fork": True, "LA": rng.integers(1, 800, n), "LD": rng.integers(0, 400, n),
        "NF": rng.integers(1, 20, n), "ND": rng.integers(1, 6, n), "EXP": rng.integers(0, 80, n),
        "SEXP": rng.integers(0, 40, n), "title_len": rng.integers(10, 90, n),
        "label_revert": False, "revert_window_closed": True,
        "label_hotfix": False, "hotfix_window_closed": True,
        "label_szz_bug": rng.random(n) < 0.02, "szz_window_closed": True,
        "label_bad": rng.random(n) < 0.05, "label_bad_observed": True})


class FakeCursor:
    """Answers the two statements Database.latest sends, from a table held in memory."""

    def __init__(self, table, fail_times, state):
        self.table, self.fail_times, self.state = table, fail_times, state
        self.rows, self.description = [], []

    def execute(self, sql, params):
        if self.state["failures"] < self.fail_times:
            self.state["failures"] += 1
            raise ConnectionError("server closed the connection unexpectedly")
        t = self.table
        if "plan_entitlements" in sql:                     # the tenant's plan: free unless the test says pro
            t = pd.DataFrame({"repo_model": [self.state.get("repo_model", False)]})
        elif "ORDER BY" in sql:
            if params[0] is not None and len(params) == 2:
                t = t[t["repo"] == params[0]]
            t = t.sort_values("created_at", ascending=False).head(params[-1])
        else:
            repos, before, after = params
            t = t[t["repo"].isin(repos) & (t["created_at"] < before) & (t["created_at"] >= after)]
        self.rows = list(t.itertuples(index=False, name=None))
        self.description = [type("C", (), {"name": c})() for c in t.columns]
        self.state["statements"] += 1

    def fetchmany(self, n):
        got, self.rows = self.rows[:n], self.rows[n:]
        return got

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class FakeConnection:
    def __init__(self, table, fail_times, state):
        self.table, self.fail_times, self.state = table, fail_times, state

    def execute(self, sql, params=()):
        self.state.setdefault("executed", []).append((sql, tuple(params)))

    def cursor(self, name=None):
        return FakeCursor(self.table, self.fail_times, self.state)

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def a_database(table, fail_times=0, **kw):
    state = {"failures": 0, "statements": 0}
    kw.setdefault("batch", 100)
    db = Database(dsn="postgresql://stub", table="mined_prs", **kw)
    db.connect = lambda: FakeConnection(table, fail_times, state)
    db.state = state
    return db


# ---------------------------------------------------------------- the table name
def test_a_table_name_is_an_identifier_not_a_value():
    assert table_name("mined_prs") == '"mined_prs"'
    assert table_name("riffle.mined_prs") == '"riffle"."mined_prs"'
    assert table_name('mined"; drop table users; --') == '"mineddroptableusers--"'
    with pytest.raises(ValueError):
        table_name("a.b.c")


# ---------------------------------------------------------------- reading
def test_a_table_without_quoted_names_has_its_columns_put_back():
    """Postgres folds LA to la; the features would read blank, so the trainer renames and says that it did."""
    table = mined(400).rename(columns=str.lower)
    got = a_database(table).latest(100)
    assert "LA" in got.rows.columns and "EXP" in got.rows.columns
    assert "LA" in got.renamed and "EXP" in got.renamed


def test_the_latest_rows_come_back_with_their_history_context():
    table = mined(600)
    got = a_database(table).latest(100)
    assert got.train_prs == 100
    assert got.context_prs > 0                               # older PRs, read so the history is not empty
    assert len(got.rows) == got.train_prs + got.context_prs
    newest = table.sort_values("created_at").tail(100)["pr_number"].tolist()
    assert sorted(got.rows[got.rows["_train_window"]]["pr_number"]) == sorted(newest)


def test_only_the_asked_for_repo_is_trained_on():
    got = a_database(mined(600)).latest(50, repo="o/b")
    assert set(got.rows[got.rows["_train_window"]]["repo"]) == {"o/b"}


def test_rows_arrive_in_batches():
    db = a_database(mined(600), batch=25)
    seen = []
    got = db.latest(100, on_batch=lambda n, b: seen.append((n, b)))
    assert (100, 4) in seen                                  # the training window, 25 rows at a time
    assert got.batches > 4 and got.context_prs > 0           # and the history window after it


def test_a_dropped_connection_is_retried(monkeypatch):
    monkeypatch.setattr(db_module.time, "sleep", lambda s: None)
    db = a_database(mined(300), fail_times=2)
    got = db.latest(50)
    assert got.train_prs == 50 and len(got.retries) == 2


def test_it_gives_up_after_the_last_retry(monkeypatch):
    monkeypatch.setattr(db_module.time, "sleep", lambda s: None)
    db = a_database(mined(300), fail_times=99, retries=3)
    with pytest.raises(ConnectionError):
        db.latest(50)
    assert db.state["failures"] == 3


def test_an_empty_table_is_not_a_crash():
    got = a_database(mined(0)).latest(100)
    assert got.train_prs == 0 and got.rows.empty


# ---------------------------------------------------------------- the job
class FakeRegistry(publish.Registry):
    """Records what would have been registered."""

    def __init__(self, work_dir):
        super().__init__(tracking_uri="stub://", work_dir=work_dir, client=object())
        self.registered = []

    def register(self, folder, scope, repo, model_name, job, params, metrics):
        name = self.name_for(scope, repo, model_name)
        self.registered.append({"name": name, "folder": folder, "params": params, "metrics": metrics,
                                "bundles": sorted(os.listdir(folder))})
        return {"model": name, "version": str(len(self.registered)), "alias": None}


def a_trainer(tmp_path, table=None, **kw):
    db = a_database(mined(1200) if table is None else table, **kw)
    return Trainer(database=db, registry=FakeRegistry(str(tmp_path / "work")), allow_global=True)


def test_the_trainer_refuses_a_global_model_unless_allowed(tmp_path, monkeypatch):
    """The weekly CronJob trains the global model; the trainer trains repo models (its global versions could
    never pass promote.py's gates)."""
    monkeypatch.delenv("RIFFLE_ALLOW_GLOBAL", raising=False)
    trainer = Trainer(database=a_database(mined(100)), registry=FakeRegistry(str(tmp_path / "work")))
    with pytest.raises(ValueError, match="weekly training CronJob"):
        trainer.submit("global", 100)
    monkeypatch.setenv("RIFFLE_ALLOW_GLOBAL", "1")
    assert Trainer(database=a_database(mined(100)), registry=FakeRegistry(str(tmp_path / "w2"))).allow_global


def wait_for(job, seconds=30):
    import time

    for _ in range(int(seconds * 20)):
        if job.state in ("done", "failed"):
            return job
        time.sleep(0.05)
    raise AssertionError(f"job stayed {job.state}")


def test_a_job_that_cannot_train_says_why_and_does_not_register(tmp_path):
    """Too few trainable rows: the run fails loudly rather than registering a model fitted on nothing."""
    trainer = a_trainer(tmp_path)
    job = wait_for(trainer.submit("global", 50))
    assert job.state == "failed" and "minimum" in job.error
    assert trainer.registry.registered == []


def test_a_job_for_a_repo_needs_the_repo(tmp_path):
    with pytest.raises(ValueError):
        a_trainer(tmp_path).submit("repo", 100, tenant_id="48213")


def test_a_job_for_a_repo_needs_its_tenant(tmp_path):
    """Without app.tenant_id, row-level security shows only the public corpus (ADR 0029)."""
    with pytest.raises(ValueError, match="tenant_id"):
        a_trainer(tmp_path).submit("repo", 100, repo="o/a")


def test_a_global_job_takes_no_tenant(tmp_path):
    with pytest.raises(ValueError, match="tenant_id"):
        a_trainer(tmp_path).submit("global", 100, tenant_id="48213")


def test_a_free_tenant_gets_no_repo_model(tmp_path):
    """Repo models are a pro entitlement (plan_entitlements, migration 20261204000001); the scorer would not use one
    for a free tenant."""
    trainer = a_trainer(tmp_path)
    with pytest.raises(ValueError, match="plan"):
        trainer.submit("repo", 100, repo="o/a", tenant_id="48213")
    assert trainer.recent() == []
    plan_read = [p for sql, p in trainer.db.state["executed"] if "app.tenant_id" in sql]
    assert plan_read == [("48213",)]                     # read as the tenant, under row-level security


def test_a_pro_tenant_gets_a_repo_job(tmp_path):
    trainer = a_trainer(tmp_path)
    trainer.db.state["repo_model"] = True
    job = trainer.submit("repo", 100, repo="o/a", tenant_id="48213")
    assert job.scope == "repo" and job.tenant_id == "48213"
    wait_for(job)


def test_an_unreadable_plan_is_treated_as_free(tmp_path, monkeypatch):
    trainer = a_trainer(tmp_path)

    def down(tenant_id):
        raise ConnectionError("postgres down")
    monkeypatch.setattr(trainer.db, "repo_model_allowed", down)
    with pytest.raises(ValueError, match="plan"):
        trainer.submit("repo", 100, repo="o/a", tenant_id="48213")


def test_a_tenant_read_sets_the_tenant_before_every_statement():
    db = a_database(mined(600))
    db.latest(50, repo="o/b", tenant_id="48213")
    sets = [p for sql, p in db.state["executed"] if "app.tenant_id" in sql]
    assert sets == [("48213",)] * db.state["statements"] and db.state["statements"] == 2


def test_a_corpus_read_sets_no_tenant():
    db = a_database(mined(600))
    db.latest(50)
    assert not db.state.get("executed")


def test_the_tenants_own_row_wins_over_the_corpus_copy():
    """A PR can be in the corpus and in the tenant's rows; the tenant's row is the one trained on."""
    corpus = mined(300).assign(tenant_id=None, LA=1)
    own = corpus.tail(20).assign(tenant_id="48213", LA=999)
    got = a_database(pd.concat([corpus, own], ignore_index=True)).latest(300, tenant_id="48213")
    rows = got.rows.set_index(["repo", "pr_number"])
    assert not rows.index.duplicated().any()
    for key in own.set_index(["repo", "pr_number"]).index:
        assert rows.loc[key, "tenant_id"] == "48213" and rows.loc[key, "LA"] == 999


def test_an_unknown_scope_is_refused(tmp_path):
    with pytest.raises(ValueError):
        a_trainer(tmp_path).submit("everything", 100)


def test_a_job_is_remembered_and_can_be_followed(tmp_path):
    trainer = a_trainer(tmp_path)
    job = wait_for(trainer.submit("global", 50))
    assert trainer.get(job.id) is job
    seen = trainer.recent(5)[0]
    assert seen["id"] == job.id and seen["rows_requested"] == 50 and seen["log"]


def test_the_history_rows_are_read_but_never_trained_on(tmp_path):
    """The context window exists so history is real; counting it as training data would be the bug."""
    trainer = a_trainer(tmp_path)
    job = wait_for(trainer.submit("global", 100))
    note = " ".join(s["step"] for s in job.log)
    assert "history only" in note


# ---------------------------------------------------------------- naming and promotion
def test_the_model_name_matches_what_the_scorer_asks_for():
    reg = publish.Registry(tracking_uri="stub://", client=object())
    assert reg.name_for("global", None, None) == "riffle-outcome-setup-g"
    assert reg.name_for("repo", "facebook/react", None) == "riffle-outcome-facebook-react"
    assert reg.name_for("repo", "facebook/react", "custom-name") == "custom-name"


def test_a_repo_job_trains_one_bundle_and_a_global_job_two():
    from riffle_trainer.jobs import BUNDLES

    assert BUNDLES["repo"] == ("seen_repos",)
    assert BUNDLES["global"] == ("seen_repos", "new_repos")


# ---------------------------------------------------------------- the tenant path
class _Booster:
    """A continued booster: it only has to answer predict() for the calibration step."""

    def __init__(self, name):
        self.name = name

    def predict(self, X, raw_score=False):
        return np.zeros((len(X), 5))

    def __eq__(self, other):
        return self.name == other


class StubChampion:
    """A loaded bundle, without boosters: enough for refine() to decide what it keeps and what it refits."""

    def __init__(self, seeds=1):
        from riffle_scorer.bundle import BINARY_TASKS, REASONS, Encoder
        import outcome_features as OF

        self.path = "-"
        self.encoder = Encoder({}, OF.FEATURES, OF.CATEGORICAL)
        self.meta = {"features": list(OF.FEATURES), "seeds": {str(s): {"dense": {"num": [], "cat": {}, "mu": [],
                                                                                "sd": [], "miss": []}}
                                                              for s in range(seeds)}}
        base = {"outcome": {"models": {"lgb": "base-lgb", "xgb": ("base-xgb", 400),
                                       "logreg": ("dense", np.zeros((3, 4)), np.zeros(3))},
                            "cal": {m: np.zeros(3) for m in ("lgb", "xgb", "logreg")}, "blend": np.zeros(4)},
                "reason": (_Booster("base-reason"), np.zeros(len(REASONS)), 0.5,
                           np.full(len(REASONS), 1 / len(REASONS))),
                "binary": {t: ("const", 0.01) for t in BINARY_TASKS}}
        self.seeds = {s: base for s in range(seeds)}


def a_refined(monkeypatch, n=400, va_rows=200):
    """refine() with the booster calls stubbed: what it keeps and what it refits is the behaviour under test."""
    from riffle_trainer import tenant

    monkeypatch.setattr(tenant, "_continue_xgb", lambda booster, p, X, y, w, r: (f"continued({booster})", r + 200))
    monkeypatch.setattr(tenant, "member_scores", lambda name, m, X: np.zeros((len(X), 3)))
    monkeypatch.setattr(tenant, "_continue_lgb", lambda booster, *a, **k: _Booster(f"continued({booster})"))
    monkeypatch.setattr(tenant.T, "fit_vector", lambda Z, y, w: np.full(3, 0.5))
    monkeypatch.setattr(tenant.T, "fit_blend", lambda Ps, y, w: np.full(4, 0.5))
    d = mined(n).assign(ah_n=1.0)
    d["y"] = d["outcome_3class"].map({"lands_clean": 0, "lands_after_rework": 1, "goes_nowhere": 2})
    d["t_obs"], d["t_close"] = 0.0, 0.0
    X = pd.DataFrame(np.zeros((n, 4)))
    trainable = np.ones(n, bool)
    va = np.zeros(n, bool)
    va[:va_rows] = True
    return tenant.refine(StubChampion(), X, d["y"].to_numpy(), d, trainable & ~va, va,
                         np.ones(n), d["repo"].to_numpy())


def test_a_tenant_model_continues_the_champions_trees(monkeypatch):
    out = a_refined(monkeypatch)
    models = out["seeds"][0]["outcome"]["models"]
    assert models["lgb"] == "continued(base-lgb)"               # _Booster compares by the name it was built with
    assert models["xgb"] == ("continued(base-xgb)", 600)        # the champion's 400 rounds plus this repo's 200


def test_a_tenant_model_keeps_what_one_repo_cannot_improve(monkeypatch):
    out = a_refined(monkeypatch)
    assert out["seeds"][0]["outcome"]["models"]["logreg"] == ("dense", ) + tuple(
        out["seeds"][0]["outcome"]["models"]["logreg"][1:])      # the champion's coefficients, untouched
    assert any("logistic regression" in c for c in out["carried_over"])
    assert all(b[0] == "const" for b in out["seeds"][0]["binary"].values())   # labels stay at the champion's


def test_a_small_repo_keeps_the_champions_calibration(monkeypatch):
    """Refitting a temperature on 20 PRs would be worse than the fit it replaced, so it is not done."""
    out = a_refined(monkeypatch, n=300, va_rows=20)
    assert np.array_equal(out["seeds"][0]["outcome"]["blend"], np.zeros(4))   # the champion's, not 0.5
    assert any("too few held-out PRs" in c for c in out["carried_over"])


def test_a_repo_with_enough_rows_is_recalibrated(monkeypatch):
    out = a_refined(monkeypatch, n=600, va_rows=300)
    assert np.array_equal(out["seeds"][0]["outcome"]["blend"], np.full(4, 0.5))
    assert not any("too few held-out PRs" in c for c in out["carried_over"])


def test_a_tenant_reason_model_does_not_shrink_to_the_base_rate(monkeypatch):
    """new_repos halves the reason model because it meets strangers; a repo's own model knows the repo."""
    out = a_refined(monkeypatch, n=600, va_rows=300)
    assert out["seeds"][0]["reason"][2] == 1.0
