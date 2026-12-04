"""POST /explain over real HTTP on a free local port, with a fake worker: the request contract and the status codes."""
import json
import threading
import urllib.error
import urllib.request

import pytest

from explainer import worker
from explainer.__main__ import serve


class FakeWorker:
    def __init__(self, outcome=None, error=None):
        self.outcome, self.error, self.calls = outcome, error, []

    def explain(self, tenant, delivery, regenerate=False):
        self.calls.append((tenant, delivery, regenerate))
        if self.error:
            raise self.error
        return self.outcome


SUMMARY = {"delivery_id": "d-1", "summary": "s", "checklist": [], "model": "m", "at": "2026-12-03T11:00:00+00:00",
           "cached": False}


@pytest.fixture
def server():
    started = []

    def start(w):
        ready, stopping = threading.Event(), threading.Event()
        ready.set()
        srv = serve(0, w, ready, stopping)
        started.append(srv)
        return f"http://127.0.0.1:{srv.server_address[1]}"

    yield start
    for srv in started:
        srv.shutdown()
        srv.server_close()


def post(base, body, path="/explain"):
    data = body if isinstance(body, bytes) else json.dumps(body).encode()
    req = urllib.request.Request(base + path, data=data, method="POST", headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        raw = e.read()
        return e.code, (json.loads(raw) if raw.startswith(b"{") else raw)


def test_a_summary_comes_back_as_200(server):
    w = FakeWorker(worker.Outcome("summarised", SUMMARY))
    base = server(w)
    assert post(base, {"tenant_id": "48213", "delivery_id": "d-1"}) == (200, SUMMARY)
    assert post(base, {"tenant_id": "48213", "delivery_id": "d-1", "regenerate": True})[0] == 200
    assert w.calls == [("48213", "d-1", False), ("48213", "d-1", True)]


@pytest.mark.parametrize("result,status", [("disabled", 503), ("not_opted_in", 403), ("no_reasons", 404),
                                           ("rate_limited", 429), ("no_summary", 502)])
def test_each_refusal_has_its_status_and_a_message(server, result, status):
    code, body = post(server(FakeWorker(worker.Outcome(result))), {"tenant_id": "48213", "delivery_id": "d-1"})
    assert code == status and body["error"] == result and body["message"]


@pytest.mark.parametrize("body", [b"not json", b"[]", {"tenant_id": "0", "delivery_id": "d"},
                                  {"tenant_id": "48213"}, {"tenant_id": 48213, "delivery_id": "d"},
                                  {"tenant_id": "48213", "delivery_id": ""},
                                  {"tenant_id": "48213", "delivery_id": "d", "regenerate": "yes"},
                                  {"tenant_id": "48213", "delivery_id": "x" * 201}])
def test_bad_requests_never_reach_the_worker(server, body):
    w = FakeWorker(worker.Outcome("summarised", SUMMARY))
    code, out = post(server(w), body)
    assert code == 400 and out["error"] == "bad_request" and w.calls == []


def test_a_database_error_is_a_500(server):
    code, out = post(server(FakeWorker(error=RuntimeError("postgres down"))), {"tenant_id": "1", "delivery_id": "d"})
    assert code == 500 and out["error"] == "error"


def test_other_paths_are_404_and_health_still_answers(server):
    base = server(FakeWorker())
    assert post(base, {}, path="/v1/explain")[0] == 404
    with urllib.request.urlopen(base + "/healthz", timeout=5) as r:
        assert r.status == 200
