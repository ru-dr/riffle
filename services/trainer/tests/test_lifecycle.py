"""The trainer's part of the model lifecycle (ADR 0037): the extra calibration a tenant can ask for is fitted on the
held-out rows, saved in the bundle and reported honestly (cross-fitted); the retrain job runs the repos the daily
health job marked due today, with each tenant's calibration method."""
from __future__ import annotations

import json
import os
import sys
from types import SimpleNamespace

import numpy as np
import pandas as pd
import pytest

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path[:0] = [HERE, os.path.join(ROOT, "services", "scorer"), os.path.join(ROOT, "services", "scorer", "tests"),
                os.path.join(ROOT, "pipelines", "training")]

from riffle_scorer import bundle as B  # noqa: E402
from riffle_trainer import retrain  # noqa: E402
from riffle_trainer import train as T  # noqa: E402
from riffle_trainer.jobs import Trainer  # noqa: E402


def distorted(n=6000, seed=0):
    """Honest probabilities pushed towards the middle: outcomes drawn from the honest ones."""
    rng = np.random.default_rng(seed)
    honest = rng.dirichlet([0.6, 0.6, 0.6], n)
    y = np.array([rng.choice(3, p=p) for p in honest])
    shown = 0.5 * honest + 0.5 / 3
    return shown, y


@pytest.mark.parametrize("method", ["isotonic", "platt"])
def test_the_extra_calibration_fixes_squashed_probabilities(method):
    P, y = distorted()
    post = T.fit_post_calibration(P[:3000], y[:3000], method)
    assert post["method"] == method and len(post["params"]) == 3
    json.dumps(post)                                                   # it goes into meta.json
    Q = B.apply_post(P[3000:], post)
    np.testing.assert_allclose(Q.sum(1), 1.0, atol=1e-9)
    assert T.calibration_error(Q, y[3000:]) < T.calibration_error(P[3000:], y[3000:]) / 2


def test_none_is_no_calibration_and_an_unknown_method_is_refused():
    P, y = distorted(300)
    assert T.fit_post_calibration(P, y, "none") is None
    with pytest.raises(ValueError):
        T.fit_post_calibration(P, y, "magic")


def test_validation_scores_save_the_calibration_and_report_it_cross_fitted(tmp_path):
    tiny_bundle = pytest.importorskip("tiny_bundle")
    path = tiny_bundle.make(str(tmp_path / "b"))
    b = B.load(path)
    rng = np.random.default_rng(3)
    raw = pd.DataFrame({c: rng.gamma(1.0, 3.0, 600) for c in b.features if c != "change_intent"})
    raw["change_intent"] = rng.choice(["bugfix", "feature"], 600)
    X, y, va = b.encoder.transform(raw), rng.integers(0, 3, 600), np.ones(600, bool)
    plain = T.validation_scores(path, X, y, va)
    assert "val_calibration_error" in plain and "post_calibration" not in json.load(open(f"{path}/meta.json"))
    got = T.validation_scores(path, X, y, va, "isotonic")
    meta = json.load(open(f"{path}/meta.json"))
    assert meta["post_calibration"]["method"] == "isotonic"
    assert got["val_skill_before_calibration"] == pytest.approx(plain["val_skill"])
    assert all(isinstance(v, float) or isinstance(v, int) for v in got.values())   # all of them are MLflow metrics
    with pytest.raises(ValueError, match="already"):
        T.validation_scores(path, X, y, va, "platt")
    T.validation_scores(path, X, y, va)                                # serving numbers of a calibrated bundle: fine


def test_a_job_refuses_an_unknown_calibration(tmp_path):
    trainer = Trainer(database=SimpleNamespace(), registry=SimpleNamespace(work_dir=str(tmp_path)), allow_global=True)
    with pytest.raises(ValueError, match="calibration"):
        trainer.submit("global", 100, calibration="magic")


class FakeDb:
    """Answers retrain.due's statements: the tenants, today's model_health rows, the tenant's settings."""

    def __init__(self, health, settings):
        self.health, self.settings, self.seen = health, settings, []

    def _run(self, sql, params, on_batch=None, tenant_id=None):
        self.seen.append((sql.split()[1], tenant_id))
        if "FROM tenants" in sql:
            return pd.DataFrame({"tenant_id": list(self.health)}), 1, []
        if "FROM model_health" in sql:
            rows = self.health[tenant_id]
            return pd.DataFrame(rows, columns=["repo", "retrain_reason"]), 1, []
        rules = self.settings.get(tenant_id)
        return pd.DataFrame({"rules": [rules]} if rules is not None else {"rules": []}), 1, []


class FakeTrainer:
    def __init__(self, db, fail=()):
        self.db, self.fail, self.calls = db, set(fail), []

    def submit(self, scope, rows, repo=None, tenant_id=None, calibration="none", wait=False):
        self.calls.append((scope, repo, tenant_id, calibration, wait))
        if repo == "free/x":
            raise ValueError("tenant is not on a plan with repo models")
        state = "failed" if repo in self.fail else "done"
        return SimpleNamespace(state=state, id="j1", error="boom" if state == "failed" else None,
                               result={"registered": {"version": "4"}})


def test_the_retrain_job_runs_todays_due_repos_with_each_tenants_calibration():
    db = FakeDb({"7": [("acme/pay", "drift"), ("acme/web", "schedule")], "8": [], "9": [("free/x", "schedule")]},
                {"7": {"model": {"lifecycle": {"calibration": {"method": "platt"}}}}})
    t = FakeTrainer(db, fail={"acme/web"})
    done = retrain.run(t, do_apply=True, rows=500)
    assert t.calls == [("repo", "acme/pay", "7", "platt", True), ("repo", "acme/web", "7", "platt", True),
                       ("repo", "free/x", "9", "none", True)]
    assert [d["state"] for d in done] == ["done", "failed", "refused"]
    assert all(tenant is not None for kind, tenant in db.seen if kind != "tenant_id")   # tenant rows as the tenant


def test_without_apply_it_only_lists():
    db = FakeDb({"7": [("acme/pay", "schedule")]}, {})
    t = FakeTrainer(db)
    assert retrain.run(t, do_apply=False) == [{"tenant_id": "7", "repo": "acme/pay", "reason": "schedule",
                                               "calibration": "none", "state": "would train"}]
    assert t.calls == []
