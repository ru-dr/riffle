"""The tenant purge with fakes for Postgres, the buckets and MLflow: what it deletes, what it keeps, dry runs and
failures. test_purge_postgres.py runs it against the real migrations."""
import io
import json
import logging
import urllib.error
from contextlib import contextmanager
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest

from pr_miner import purge

WHEN = datetime(2026, 10, 1, tzinfo=timezone.utc)


class FakeStore:
    def __init__(self, tenants, repos=None, in_use=(), still_due=True):
        self.tenants, self._repos, self.in_use, self.still_due = tenants, repos or {}, set(in_use), still_due
        self.deleted, self.rolled_back, self.committed = [], [], []

    def due(self):
        return list(self.tenants)

    def account_in_use(self, t):
        return t.tenant_id in self.in_use

    def repos(self, tenant_id):
        return self._repos.get(tenant_id, [])

    @contextmanager
    def transaction(self):
        marker = len(self.deleted)
        try:
            yield
        except Exception:
            self.rolled_back += self.deleted[marker:]
            del self.deleted[marker:]
            raise
        self.committed += self.deleted[marker:]

    def delete(self, tenant_id):
        if not self.still_due:
            return False
        self.deleted.append(tenant_id)
        return True


class FakeBucket:
    def __init__(self, names, fail=False):
        self.names, self.fail = set(names), fail

    def list(self, prefix):
        return sorted(n for n in self.names if n.startswith(prefix))

    def delete(self, prefix):
        if self.fail:
            raise RuntimeError("storage down")
        gone = self.list(prefix)
        self.names -= set(gone)
        return len(gone)


class FakeMlflow:
    def __init__(self, models=(), runs=None):
        self.models, self._runs, self.deleted_runs = set(models), dict(runs or {}), []

    def model_exists(self, name):
        return name in self.models

    def delete_model(self, name):
        there = name in self.models
        self.models.discard(name)
        return there

    def runs(self, repo):
        return list(self._runs.get(repo, []))

    def delete_run(self, run_id):
        self.deleted_runs.append(run_id)
        for runs in self._runs.values():
            if run_id in runs:
                runs.remove(run_id)


def tenant(tid="48213", login="acme-corp"):
    return purge.Tenant(tid, login, WHEN)


def world(**kw):
    score_log = FakeBucket(["score_log/tenant=48213/date=2026-09-01/a.parquet.enc",
                            "score_log/tenant=48213/date=2026-09-02/b.parquet.enc",
                            "score_log/tenant=482130/date=2026-09-01/c.parquet.enc"])      # another tenant: kept
    snapshots = FakeBucket(["pr-miner-history/48213/acme-corp__payments/history.partial.jsonl",
                            "pr-miner-history/482130/x__y/history.partial.jsonl", "releases/dataset_merged.parquet"])
    ml = FakeMlflow(models={"riffle-outcome-acme-corp-payments", "riffle-outcome-setup-g", "riffle-outcome-x-y"},
                    runs={"acme-corp/payments": ["r1", "r2"]})
    store = FakeStore([tenant()], {"48213": ["acme-corp/payments", "acme-corp/web"]}, **kw)
    return store, score_log, snapshots, ml


def test_apply_deletes_the_row_and_everything_outside_postgres(caplog):
    store, score_log, snapshots, ml = world()
    with caplog.at_level(logging.INFO, logger="pr_miner.purge"):
        out = purge.Purger(store, score_log, snapshots, ml, apply=True).run()
    assert out == {"purged": 1} and store.committed == ["48213"]
    assert score_log.names == {"score_log/tenant=482130/date=2026-09-01/c.parquet.enc"}   # tenant=48213/ only
    assert snapshots.names == {"pr-miner-history/482130/x__y/history.partial.jsonl", "releases/dataset_merged.parquet"}
    assert ml.models == {"riffle-outcome-setup-g", "riffle-outcome-x-y"}                  # the global model stays
    assert ml.deleted_runs == ["r1", "r2"]
    rec = next(r for r in caplog.records if r.getMessage() == "purged tenant")
    assert (rec.tenant_id, rec.score_log_objects, rec.history_objects, rec.runs) == ("48213", 2, 1, 2)
    assert rec.models == ["riffle-outcome-acme-corp-payments"] and rec.dry_run is False


def test_a_second_run_finds_nothing_left():
    store, score_log, snapshots, ml = world()
    purge.Purger(store, score_log, snapshots, ml, apply=True).run()
    again = purge.Purger(store, score_log, snapshots, ml, apply=True)
    assert again.outside(tenant(), ["acme-corp/payments"], False) == {
        "score_log_objects": 0, "history_objects": 0, "models": [], "runs": 0, "models_kept": False}


def test_a_dry_run_changes_nothing_and_reports_what_it_would_delete(caplog):
    store, score_log, snapshots, ml = world()
    before = (set(score_log.names), set(snapshots.names), set(ml.models))
    with caplog.at_level(logging.INFO, logger="pr_miner.purge"):
        assert purge.Purger(store, score_log, snapshots, ml, apply=False).run() == {"would_purge": 1}
    assert (score_log.names, snapshots.names, ml.models) == before and store.deleted == [] and ml.deleted_runs == []
    rec = next(r for r in caplog.records if r.getMessage() == "would purge tenant")
    assert (rec.score_log_objects, rec.history_objects, rec.models, rec.runs) == (
        2, 1, ["riffle-outcome-acme-corp-payments"], 2)


def test_installed_again_since_listed_is_kept():
    store, score_log, snapshots, ml = world(still_due=False)
    assert purge.Purger(store, score_log, snapshots, ml, apply=True).run() == {"kept": 1}
    assert len(score_log.names) == 3 and len(ml.models) == 3                # nothing outside was touched


def test_models_an_account_installed_again_still_uses_are_kept():
    store, score_log, snapshots, ml = world(in_use={"48213"})
    assert purge.Purger(store, score_log, snapshots, ml, apply=True).run() == {"purged": 1}
    assert "riffle-outcome-acme-corp-payments" in ml.models and ml.deleted_runs == []
    assert len(score_log.names) == 1                                        # its own score log still goes


def test_a_failure_outside_postgres_rolls_the_row_back_and_fails_the_job():
    store, _, snapshots, ml = world()
    broken = FakeBucket(["score_log/tenant=48213/x"], fail=True)
    other = tenant("7", "someone")
    store.tenants.append(other)
    assert purge.Purger(store, broken, snapshots, ml, apply=True).run() == {"failed": 2}
    assert store.committed == [] and store.rolled_back == ["48213", "7"]


def test_one_failed_tenant_does_not_stop_the_others():
    store, score_log, snapshots, ml = world()
    store.tenants.insert(0, tenant("7", "someone"))
    ml_delete = ml.delete_model

    def flaky(name):
        if name.startswith("riffle-outcome-someone"):
            raise purge.MlflowError("500")
        return ml_delete(name)
    ml.delete_model = flaky
    store._repos["7"] = ["someone/repo"]
    assert purge.Purger(store, score_log, snapshots, ml, apply=True).run() == {"failed": 1, "purged": 1}
    assert store.committed == ["48213"]


def test_apply_refuses_to_run_without_every_store():
    with pytest.raises(SystemExit, match="BUCKET_SNAPSHOTS"):
        purge.from_env(apply=True, env={"RIFFLE_DB_DSN": "x", "BUCKET_SCORE_LOG": "b", "MLFLOW_TRACKING_URI": "u"})
    with pytest.raises(SystemExit, match="RIFFLE_DB_DSN"):
        purge.from_env(apply=False, env={})


def test_model_names_match_the_scorer():
    assert purge.model_name("facebook/react") == "riffle-outcome-facebook-react"
    assert purge.model_name("Acme Corp/Pay.ments_v2") == "riffle-outcome-acme-corp-pay.ments_v2"
    assert purge.model_name("a/b", "m-{slug}") == "m-a-b"


def test_bucket_deletes_only_under_the_prefix_and_tolerates_a_vanished_object():
    from google.api_core.exceptions import NotFound
    deleted = []

    class Blob:
        def __init__(self, name):
            self.name = name

        def delete(self):
            if self.name.endswith("gone"):
                raise NotFound("gone")
            deleted.append(self.name)

    names = ["score_log/tenant=1/a", "score_log/tenant=1/gone", "score_log/tenant=12/b"]
    client = SimpleNamespace(list_blobs=lambda bucket, prefix: [Blob(n) for n in names if n.startswith(prefix)],
                             bucket=lambda name: SimpleNamespace(blob=Blob))
    b = purge.Bucket("score-log", client=client)
    assert b.list("score_log/tenant=1/") == ["score_log/tenant=1/a", "score_log/tenant=1/gone"]
    assert b.delete("score_log/tenant=1/") == 2 and deleted == ["score_log/tenant=1/a"]


class Res(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        self.close()


def opener(answers):
    """A fake urlopen answering by (method, path); `calls` records (method, path, body)."""
    def call(req, timeout=None):
        path = req.full_url.split("/api/2.0/mlflow/", 1)[1].split("?", 1)[0]
        call.calls.append((req.get_method(), path, json.loads(req.data) if req.data else None))
        status, answer = answers[(req.get_method(), path)]
        if status != 200:
            raise urllib.error.HTTPError(req.full_url, status, "x", {}, io.BytesIO(json.dumps(answer).encode()))
        return Res(json.dumps(answer).encode())
    call.calls = []
    return call


def test_mlflow_rest_calls():
    missing = (404, {"error_code": "RESOURCE_DOES_NOT_EXIST"})
    o = opener({
        ("GET", "registered-models/get"): (200, {"registered_model": {"name": "m"}}),
        ("DELETE", "registered-models/delete"): (200, {}),
        ("GET", "experiments/get-by-name"): (200, {"experiment": {"experiment_id": "3"}}),
        ("POST", "runs/search"): (200, {"runs": [{"info": {"run_id": "r1"}}]}),
        ("POST", "runs/delete"): (200, {}),
    })
    m = purge.Mlflow("http://mlflow:5000/", opener=o)
    assert m.delete_model("riffle-outcome-a-b") is True
    assert m.runs("a/b'c") == ["r1"]
    m.delete_run("r1")
    search = next(c for c in o.calls if c[1] == "runs/search")
    assert search[2]["filter"] == "tags.scope = 'repo' AND tags.repo = 'a/b\\'c'" and search[2]["experiment_ids"] == ["3"]
    assert ("POST", "runs/delete", {"run_id": "r1"}) in o.calls

    gone = purge.Mlflow("http://mlflow:5000", opener=opener({("GET", "registered-models/get"): missing,
                                                              ("GET", "experiments/get-by-name"): missing}))
    assert gone.delete_model("x") is False and gone.runs("a/b") == []

    down = purge.Mlflow("http://mlflow:5000", opener=opener({("GET", "registered-models/get"): (503, {})}))
    with pytest.raises(purge.MlflowError):
        down.delete_model("x")
