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
    """Answers retrain's statements: the tenants, today's model_health rows, the tenant's settings, and the
    retrain_requests rows (claimed and finished as the SQL would, per tenant)."""

    def __init__(self, health, settings, requests=None):
        self.health, self.settings, self.seen = health, settings, []
        # {tenant: [{"id", "repo", "by", "status", ...}]}
        self.requests = {t: [dict(r) for r in rs] for t, rs in (requests or {}).items()}

    def _run(self, sql, params, on_batch=None, tenant_id=None):
        self.seen.append((sql.split()[1], tenant_id))
        if "FROM tenants" in sql:
            return pd.DataFrame({"tenant_id": list(self.health)}), 1, []
        if "FROM model_health" in sql:
            rows = self.health[tenant_id]
            return pd.DataFrame(rows, columns=["repo", "retrain_reason"]), 1, []
        if "FROM retrain_requests" in sql:
            rows = [(r["id"], r["repo"], r["by"]) for r in self.requests.get(tenant_id, []) if r["status"] == "pending"]
            return pd.DataFrame(rows, columns=["id", "repo", "requested_by"]), 1, []
        rules = self.settings.get(tenant_id)
        return pd.DataFrame({"rules": [rules]} if rules is not None else {"rules": []}), 1, []

    def _write(self, sql, params, tenant_id=None):
        assert tenant_id is not None and "retrain_requests" in sql        # every write as the tenant
        self.seen.append(("write", tenant_id))
        mine = self.requests.get(tenant_id, [])
        if "SET status = 'running'" in sql:
            for r in mine:
                if r["status"] == "pending":
                    r["status"] = "running"
                    return [(r["id"], r["repo"], r["by"])]
            return []
        status, version, error, req_id, tenant = params
        assert tenant == tenant_id
        for r in mine:
            if r["id"] == req_id and r["status"] == "running":
                r.update(status=status, version=version, error=error)
        return []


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


def test_requests_are_trained_first_with_reason_manual_tenants_take_turns_and_each_ends():
    db = FakeDb({"7": [("acme/pay", "schedule"), ("acme/web", "drift")], "9": [("free/x", "schedule")]},
                {"7": {"model": {"lifecycle": {"calibration": {"method": "isotonic"}}}}},
                requests={"7": [{"id": 1, "repo": "acme/pay", "by": "octo", "status": "pending"},
                                {"id": 2, "repo": "acme/api", "by": "octo", "status": "pending"},
                                {"id": 5, "repo": "acme/old", "by": "octo", "status": "done"}],
                          "9": [{"id": 3, "repo": "free/x", "by": "cat", "status": "pending"}]})
    t = FakeTrainer(db, fail={"acme/api"})
    done = retrain.run(t, do_apply=True, rows=500)
    # Round 1: 7's oldest, then 9's; round 2: 7's next. Then today's due repos not already trained.
    assert [c[1] for c in t.calls] == ["acme/pay", "free/x", "acme/api", "acme/web"]
    assert t.calls[0] == ("repo", "acme/pay", "7", "isotonic", True)
    assert [(d["repo"], d["reason"], d["state"]) for d in done] == [
        ("acme/pay", "manual", "done"), ("free/x", "manual", "refused"), ("acme/api", "manual", "failed"),
        ("acme/web", "drift", "done")]
    got = {r["id"]: (r["status"], r.get("version"), r.get("error")) for rs in db.requests.values() for r in rs}
    assert got[1] == ("done", "4", None)
    assert got[2] == ("failed", None, "boom")
    assert got[3][0] == "refused" and "repo models" in got[3][2]
    assert got[5][0] == "done"                                          # an old request is left alone
    assert all(tenant is not None for kind, tenant in db.seen if kind != "tenant_id")


def test_requested_only_trains_the_requests_and_nothing_due():
    db = FakeDb({"7": [("acme/web", "drift")]}, {},
                requests={"7": [{"id": 1, "repo": "acme/pay", "by": "octo", "status": "pending"}]})
    t = FakeTrainer(db)
    done = retrain.run(t, do_apply=True, rows=500, requested_only=True)
    assert [c[1] for c in t.calls] == ["acme/pay"] and done[0]["request"] == 1
    assert db.requests["7"][0]["status"] == "done"
    assert retrain.run(FakeTrainer(db), do_apply=True, requested_only=True) == []   # nothing left: ends at once


def test_a_crash_inside_a_run_still_ends_the_request():
    db = FakeDb({"7": []}, {}, requests={"7": [{"id": 1, "repo": "acme/pay", "by": "octo", "status": "pending"}]})

    class Exploding(FakeTrainer):
        def submit(self, *a, **k):
            raise RuntimeError("registry down")

    done = retrain.run(Exploding(db), do_apply=True, requested_only=True)
    assert done[0]["state"] == "failed" and db.requests["7"][0]["status"] == "failed"
    assert "registry down" in db.requests["7"][0]["error"]


def test_listing_shows_requests_once_and_claims_nothing():
    db = FakeDb({"7": [("acme/pay", "schedule"), ("acme/web", "drift")]}, {},
                requests={"7": [{"id": 1, "repo": "acme/pay", "by": "octo", "status": "pending"}]})
    t = FakeTrainer(db)
    got = retrain.run(t, do_apply=False)
    assert [(d["repo"], d["reason"]) for d in got] == [("acme/pay", "manual"), ("acme/web", "drift")]
    assert db.requests["7"][0]["status"] == "pending" and t.calls == []
    assert [d["repo"] for d in retrain.run(t, do_apply=False, requested_only=True)] == ["acme/pay"]
