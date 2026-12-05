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
