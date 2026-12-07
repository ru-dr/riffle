"""The hourly dispatcher (ADR 0045): it starts the heavy retrain-requests Job only when a request waits, never two at
once, and fails loudly when the database or the Kubernetes API does."""
from __future__ import annotations

import copy
import json
import os
import sys

import pandas as pd

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path[:0] = [HERE, os.path.join(ROOT, "services", "scorer"), os.path.join(ROOT, "pipelines", "training")]

from riffle_trainer import dispatch  # noqa: E402
from riffle_trainer.claims import STALE_HOURS  # noqa: E402

UID = "0f1e2d3c-cron"
CRONJOB = {
    "apiVersion": "batch/v1", "kind": "CronJob",
    "metadata": {"name": "retrain-requests", "namespace": "riffle-ml", "uid": UID},
    "spec": {"suspend": True, "jobTemplate": {
        "metadata": {"labels": {"kueue.x-k8s.io/queue-name": "training", "app.kubernetes.io/name": "trainer"}},
        "spec": {"backoffLimit": 2, "activeDeadlineSeconds": 14400, "template": {"spec": {
            "serviceAccountName": "trainer", "restartPolicy": "Never",
            "containers": [{"name": "retrain", "image": "outcome-trainer",
                            "command": ["python", "-m", "riffle_trainer.retrain"],
                            "args": ["--apply", "--requested-only"],
                            "resources": {"requests": {"cpu": "8", "memory": "32Gi"}}}]}}}}},
}


class FakeDb:
    """Answers the dispatcher's two statements: the active tenants, and each tenant's claimable requests (counted as
    the tenant, as row-level security would)."""

    def __init__(self, waiting=None, fail=False):
        self.waiting = waiting or {}
        self.fail = fail
        self.calls = []

    def _run(self, sql, params, on_batch=None, tenant_id=None):
        self.calls.append((sql, list(params), tenant_id))
        if self.fail:
            raise ConnectionError("database is down")
        if "FROM tenants" in sql:
            return pd.DataFrame({"tenant_id": ["7", "9"]}), 1, []
        assert "FROM retrain_requests" in sql and tenant_id == params[0] and params[1] == STALE_HOURS
        assert "status = 'pending'" in sql and "status = 'running'" in sql
        return pd.DataFrame({"n": [self.waiting.get(tenant_id, 0)]}), 1, []


class FakeKube:
    def __init__(self, jobs=(), fail_on=None):
        self.jobs = [copy.deepcopy(j) for j in jobs]
        self.fail_on = fail_on
        self.calls = []

    def request(self, method, path, body=None):
        self.calls.append((method, path, body))
        if self.fail_on and self.fail_on == method:
            raise dispatch.KubeError(f"{method} {path}: HTTP 403: forbidden")
        if method == "GET" and path.endswith("/cronjobs/retrain-requests"):
            return copy.deepcopy(CRONJOB)
        if method == "GET" and path.endswith("/jobs"):
            return {"items": copy.deepcopy(self.jobs)}
        if method == "POST" and path.endswith("/jobs"):
            self.jobs.append(body)
            return body
        raise AssertionError(f"unexpected call {method} {path}")


def job(name, owner_uid=UID, conditions=()):
    return {"metadata": {"name": name, "ownerReferences": [{"kind": "CronJob", "name": "retrain-requests",
                                                            "uid": owner_uid}]},
            "status": {"conditions": [{"type": t, "status": "True"} for t in conditions]}}


def created(kube):
    return [body for method, _, body in kube.calls if method == "POST"]


def test_nothing_waiting_starts_nothing_and_does_not_call_the_api(capsys):
    db, kube = FakeDb(), FakeKube()
    assert dispatch.main(db=db, kube=kube, ns="riffle-ml") == 0
    assert kube.calls == []
    assert [t for _, _, t in db.calls] == [None, "7", "9"]          # every tenant checked, each as itself
    assert json.loads(capsys.readouterr().out.strip())["action"] == "none"


def test_a_waiting_request_starts_exactly_one_job_from_the_template():
    db, kube = FakeDb({"9": 2}), FakeKube(jobs=[job("retrain-requests-1", conditions=["Complete"]),
                                                job("retrain-models-29", owner_uid="other")])
    out = dispatch.dispatch(db, kube, "riffle-ml", now=lambda: 1765000000.7)
    assert out == {"action": "created", "job": "retrain-requests-1765000000", "pending": 2, "tenants": 1}
    [body] = created(kube)
    tpl = CRONJOB["spec"]["jobTemplate"]
    assert body["metadata"]["name"] == "retrain-requests-1765000000"
    assert body["metadata"]["namespace"] == "riffle-ml"
    assert body["metadata"]["labels"] == tpl["metadata"]["labels"]                 # Kueue's queue label kept
    assert body["metadata"]["annotations"] == {"cronjob.kubernetes.io/instantiate": "manual"}
    assert body["metadata"]["ownerReferences"] == [{"apiVersion": "batch/v1", "kind": "CronJob",
                                                    "name": "retrain-requests", "uid": UID, "controller": True}]
    assert body["spec"] == tpl["spec"]


def test_an_active_job_means_no_second_one(capsys):
    db = FakeDb({"7": 1})
    for still in ([], ["Suspended"]):            # running, or waiting in Kueue: neither is finished
        kube = FakeKube(jobs=[job("retrain-requests-5", conditions=still)])
        assert dispatch.main(db=db, kube=kube, ns="riffle-ml") == 0
        assert created(kube) == []
    out = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert out["action"] == "none" and out["active"] == ["retrain-requests-5"]


def test_an_api_error_is_logged_and_the_exit_code_is_1(capsys, caplog):
    for method in ("GET", "POST"):
        kube = FakeKube(fail_on=method)
        assert dispatch.main(db=FakeDb({"7": 1}), kube=kube, ns="riffle-ml") == 1
        assert kube.jobs == []
    assert "dispatch failed" in caplog.text and "HTTP 403" in caplog.text
    assert json.loads(capsys.readouterr().out.strip().splitlines()[-1])["action"] == "error"


def test_a_database_error_is_logged_and_the_exit_code_is_1(caplog):
    kube = FakeKube()
    assert dispatch.main(db=FakeDb(fail=True), kube=kube, ns="riffle-ml") == 1
    assert kube.calls == [] and "database is down" in caplog.text


def test_the_api_client_sends_the_token_and_reads_errors(tmp_path, monkeypatch):
    (tmp_path / "token").write_text("tok\n")
    monkeypatch.setenv("KUBERNETES_SERVICE_PORT", "443")
    monkeypatch.setattr(dispatch.ssl, "create_default_context", lambda cafile=None: None)
    kube = dispatch.Kube(sa_dir=str(tmp_path), host="10.0.0.1")
    seen = {}

    class Resp:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def read(self):
            return b'{"metadata": {"name": "x"}}'

    def fake_urlopen(req, context=None, timeout=None):
        seen.update(url=req.full_url, auth=req.get_header("Authorization"), method=req.get_method(), body=req.data)
        return Resp()

    monkeypatch.setattr(dispatch.urllib.request, "urlopen", fake_urlopen)
    assert kube.request("POST", "/apis/batch/v1/namespaces/riffle-ml/jobs", {"a": 1}) == {"metadata": {"name": "x"}}
    assert seen == {"url": "https://10.0.0.1:443/apis/batch/v1/namespaces/riffle-ml/jobs", "auth": "Bearer tok",
                    "method": "POST", "body": b'{"a": 1}'}

    def refused(req, context=None, timeout=None):
        raise dispatch.urllib.error.URLError("connection refused")

    monkeypatch.setattr(dispatch.urllib.request, "urlopen", refused)
    try:
        kube.request("GET", "/apis/batch/v1/namespaces/riffle-ml/jobs")
    except dispatch.KubeError as err:
        assert "connection refused" in str(err)
    else:
        raise AssertionError("no KubeError")


# ---------------------------------------------------------------- the global model (ADR 0047)
GUID = "9a8b7c6d-global"
GLOBAL_CRONJOB = {
    "apiVersion": "batch/v1", "kind": "CronJob",
    "metadata": {"name": "global-training", "namespace": "riffle-ml", "uid": GUID},
    "spec": {"suspend": True, "jobTemplate": {
        "metadata": {"labels": {"kueue.x-k8s.io/queue-name": "training", "app.kubernetes.io/name": "trainer"}},
        "spec": {"backoffLimit": 2, "template": {"spec": {"restartPolicy": "Never",
                                                          "containers": [{"name": "publish", "image": "cli"}]}}}}},
}


class GlobalDb(FakeDb):
    """FakeDb plus global_model_health: one table of rows, read and claimed as the dispatcher does."""

    def __init__(self, waiting=None, rows=(), fail_global=False, fail_write=False):
        super().__init__(waiting)
        self.rows = [dict(r) for r in rows]
        self.fail_global = fail_global
        self.fail_write = fail_write
        self.writes = []

    def _run(self, sql, params, on_batch=None, tenant_id=None):
        if "global_model_health" not in sql:
            return super()._run(sql, params, on_batch, tenant_id)
        self.calls.append((sql, list(params), tenant_id))
        assert tenant_id is None                                     # a platform table: no tenant is set
        if self.fail_global:
            raise ConnectionError("relation global_model_health does not exist")
        if "retrain_due" in sql:
            assert params == [dispatch.GLOBAL_MAX_AGE_DAYS]
            due = sorted((r for r in self.rows if r["retrain_due"] and r.get("dispatched_at") is None),
                         key=lambda r: r["day"], reverse=True)
            return pd.DataFrame([{k: r.get(k) for k in ("day", "model_version", "retrain_reason")}
                                 for r in due[:1]], columns=["day", "model_version", "retrain_reason"]), 1, []
        assert "dispatched_at >" in sql
        recent = sorted((r["dispatched_at"] for r in self.rows if r.get("recent")), reverse=True)
        return pd.DataFrame({"at": recent[:1]}), 1, []

    def _write(self, sql, params, tenant_id=None):
        self.writes.append((sql, list(params)))
        assert "global_model_health" in sql and tenant_id is None
        if self.fail_write:
            raise ConnectionError("database is down")
        if "dispatched_at = now()" in sql:
            name, day, version = params
            hit = [r for r in self.rows if r["day"] == day and r["model_version"] == version
                   and r.get("dispatched_at") is None]
            for r in hit:
                r.update(dispatched_at="2026-12-15 05:30:00+00", dispatched_job=name)
            return [(r["day"],) for r in hit]
        day, version, name = params
        for r in self.rows:
            if r["day"] == day and r["model_version"] == version and r.get("dispatched_job") == name:
                r.update(dispatched_at=None, dispatched_job=None)
        return []


class GlobalKube(FakeKube):
    def __init__(self, jobs=(), fail_on=None, fail_post_global=False):
        super().__init__(jobs, fail_on)
        self.fail_post_global = fail_post_global

    def request(self, method, path, body=None):
        if method == "GET" and path.endswith("/cronjobs/global-training"):
            self.calls.append((method, path, body))
            return copy.deepcopy(GLOBAL_CRONJOB)
        if method == "POST" and self.fail_post_global and body["metadata"]["name"].startswith("global-training-"):
            self.calls.append((method, path, body))
            raise dispatch.KubeError(f"{method} {path}: HTTP 403: forbidden")
        return super().request(method, path, body)


DUE = {"day": "2026-12-15", "model_version": "riffle-outcome-setup-g/7/new_repos", "retrain_due": True,
       "retrain_reason": "drift"}


def gjob(name, conditions=()):
    return {"metadata": {"name": name, "ownerReferences": [{"kind": "CronJob", "name": "global-training",
                                                            "uid": GUID}]},
            "status": {"conditions": [{"type": t, "status": "True"} for t in conditions]}}


def last_out(capsys):
    return json.loads(capsys.readouterr().out.strip().splitlines()[-1])


def test_a_due_global_row_starts_one_global_job_and_is_marked_dispatched(monkeypatch, capsys):
    monkeypatch.setenv("RIFFLE_GLOBAL_RETRAIN_DISPATCH", "1")
    db = GlobalDb(rows=[DUE, {**DUE, "day": "2026-12-14", "retrain_due": False}])
    kube = GlobalKube(jobs=[gjob("global-training-29000000", conditions=["Complete"])])
    assert dispatch.main(db=db, kube=kube, ns="riffle-ml") == 0
    [body] = created(kube)
    name = body["metadata"]["name"]
    assert name.startswith("global-training-") and name.rsplit("-", 1)[1].isdigit()
    assert body["metadata"]["labels"] == GLOBAL_CRONJOB["spec"]["jobTemplate"]["metadata"]["labels"]  # via Kueue
    assert body["metadata"]["ownerReferences"][0]["uid"] == GUID
    spec = body["spec"]
    assert spec["template"]["metadata"]["annotations"]["riffle.dev/trigger"] == "drift"  # the run's note says why
    assert "riffle.dev/trigger" not in (GLOBAL_CRONJOB["spec"]["jobTemplate"]["spec"].get("template", {})
                                        .get("metadata", {}).get("annotations") or {})  # the CronJob is not changed
    assert {k: v for k, v in spec.items() if k != "template"} == \
        {k: v for k, v in GLOBAL_CRONJOB["spec"]["jobTemplate"]["spec"].items() if k != "template"}
    assert db.rows[0]["dispatched_at"] and db.rows[0]["dispatched_job"] == name
    out = last_out(capsys)
    assert out["action"] == "none"                                  # no tenant request
    assert out["global"]["action"] == "created" and out["global"]["due"]["reason"] == "drift"
    # the next hour: the row is dispatched, nothing more starts
    kube2 = GlobalKube()
    assert dispatch.main(db=db, kube=kube2, ns="riffle-ml") == 0
    assert created(kube2) == [] and last_out(capsys)["global"]["reason"] == "no global retrain due"


def test_an_active_global_job_means_no_new_one_and_the_row_waits(monkeypatch):
    monkeypatch.setenv("RIFFLE_GLOBAL_RETRAIN_DISPATCH", "1")
    for still in ([], ["Suspended"]):
        db = GlobalDb(rows=[DUE])
        kube = GlobalKube(jobs=[gjob("global-training-29000000", conditions=still)])
        out = dispatch.dispatch_global(db, kube, "riffle-ml")
        assert out["action"] == "none" and out["active"] == ["global-training-29000000"]
        assert created(kube) == [] and db.writes == [] and db.rows[0].get("dispatched_at") is None


def test_a_recent_global_dispatch_holds_the_next_one(monkeypatch):
    monkeypatch.setenv("RIFFLE_GLOBAL_RETRAIN_DISPATCH", "1")
    db = GlobalDb(rows=[DUE, {**DUE, "day": "2026-12-13", "dispatched_at": "2026-12-13 05:30:00+00",
                              "dispatched_job": "global-training-1", "recent": True}])
    kube = GlobalKube()
    out = dispatch.dispatch_global(db, kube, "riffle-ml")
    assert out["action"] == "none" and "168 hours" in out["reason"] and kube.calls == []
    monkeypatch.setenv("RIFFLE_GLOBAL_RETRAIN_COOLDOWN_HOURS", "0")                 # 0 switches the hold off
    assert dispatch.dispatch_global(db, kube, "riffle-ml")["action"] == "created"


def test_the_flag_off_reads_no_global_row_and_starts_nothing(monkeypatch, capsys):
    monkeypatch.delenv("RIFFLE_GLOBAL_RETRAIN_DISPATCH", raising=False)
    for value in (None, "0", ""):
        if value is not None:
            monkeypatch.setenv("RIFFLE_GLOBAL_RETRAIN_DISPATCH", value)
        db, kube = GlobalDb(rows=[DUE]), GlobalKube()
        assert dispatch.main(db=db, kube=kube, ns="riffle-ml") == 0
        assert kube.calls == [] and db.writes == []
        assert not any("global_model_health" in sql for sql, _, _ in db.calls)
        assert "global" not in last_out(capsys)


def test_a_global_failure_does_not_block_tenant_requests(monkeypatch, capsys, caplog):
    monkeypatch.setenv("RIFFLE_GLOBAL_RETRAIN_DISPATCH", "1")
    # the global table cannot be read: the tenant's Job is still created, the exit code stays 0
    db, kube = GlobalDb({"9": 1}, rows=[DUE], fail_global=True), GlobalKube()
    assert dispatch.main(db=db, kube=kube, ns="riffle-ml") == 0
    assert [b["metadata"]["name"].rsplit("-", 1)[0] for b in created(kube)] == ["retrain-requests"]
    out = last_out(capsys)
    assert out["action"] == "created" and out["global"]["action"] == "error"
    assert "global retrain dispatch failed" in caplog.text
    # the global Job cannot be created: the tenant's Job is, and the row's claim is cleared for the next hour
    db, kube = GlobalDb({"9": 1}, rows=[DUE]), GlobalKube(fail_post_global=True)
    assert dispatch.main(db=db, kube=kube, ns="riffle-ml") == 0
    assert [j["metadata"]["name"].rsplit("-", 1)[0] for j in kube.jobs] == ["retrain-requests"]
    assert db.rows[0]["dispatched_at"] is None and db.rows[0]["dispatched_job"] is None
    assert last_out(capsys)["global"]["action"] == "error"


def test_a_tenant_failure_still_runs_the_global_part_and_exits_1(monkeypatch, capsys):
    monkeypatch.setenv("RIFFLE_GLOBAL_RETRAIN_DISPATCH", "1")

    class TenantsDown(GlobalDb):
        def _run(self, sql, params, on_batch=None, tenant_id=None):
            if "FROM tenants" in sql:
                raise ConnectionError("tenants unreadable")
            return super()._run(sql, params, on_batch, tenant_id)

    db, kube = TenantsDown(rows=[DUE]), GlobalKube()
    assert dispatch.main(db=db, kube=kube, ns="riffle-ml") == 1
    out = last_out(capsys)
    assert out["action"] == "error" and out["global"]["action"] == "created"


def test_a_row_claimed_by_another_run_starts_nothing(monkeypatch):
    db, kube = GlobalDb(rows=[DUE]), GlobalKube()
    real = db._write

    def raced(sql, params, tenant_id=None):
        db.rows[0]["dispatched_at"] = "2026-12-15 05:29:59+00"          # the other run was first
        return real(sql, params, tenant_id)

    db._write = raced
    out = dispatch.dispatch_global(db, kube, "riffle-ml")
    assert out["action"] == "none" and "already dispatched" in out["reason"] and created(kube) == []
