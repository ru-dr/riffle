"""One ScoreResult through the explainer with fakes: every gate that keeps the LLM off, and the one path that writes."""
import copy
import json

import pytest

from explainer import llm, worker


class FakeStore:
    def __init__(self, opted_in=True, record=None):
        self.opted, self.record, self.saved = opted_in, record, []

    def opted_in(self, tenant_id):
        return self.opted

    def explanation(self, tenant_id, delivery_id):
        return copy.deepcopy(self.record)

    def save_summary(self, *a):
        self.saved.append(a)
        return True


class FakeLLM:
    def __init__(self, out=llm.Summary("Lands rarely here.", ["Check tests"], "claude-sonnet-5-5")):
        self.out, self.calls = out, []

    def summarise(self, record, facts):
        self.calls.append((record, facts))
        return self.out


class FakeGitHub:
    def __init__(self, fail=False):
        self.fail = fail

    def pr_facts(self, *a):
        if self.fail:
            raise RuntimeError("github down")
        return {"title": "t", "changed_files": 1, "additions": 1, "deletions": 0, "diff": "a.py"}


def test_off_by_default_nothing_is_read_or_sent(score_result):
    w = worker.Worker(store=None, llm=None)
    assert w.handle(score_result) == "disabled"


def test_an_installation_that_did_not_opt_in_sends_nothing(score_result, record):
    model = FakeLLM()
    w = worker.Worker(store=FakeStore(opted_in=False, record=record), llm=model, enabled=True)
    assert w.handle(score_result) == "not_opted_in" and model.calls == []


def test_an_opted_in_ranked_score_gets_a_summary(score_result, record):
    store, model = FakeStore(record=record), FakeLLM()
    w = worker.Worker(store=store, llm=model, github=FakeGitHub(), enabled=True)
    assert w.handle(score_result) == "summarised"
    assert store.saved == [("48213", "d-1", "Lands rarely here.", ["Check tests"], "claude-sonnet-5-5")]
    assert model.calls[0][1]["title"] == "t"


def test_github_down_still_summarises_the_reasons(score_result, record):
    store, model = FakeStore(record=record), FakeLLM()
    w = worker.Worker(store=store, llm=model, github=FakeGitHub(fail=True), enabled=True)
    assert w.handle(score_result) == "summarised" and model.calls[0][1] is None


def test_unranked_duplicate_and_failed_calls_write_nothing(score_result, record):
    unranked = json.dumps({**json.loads(score_result), "rank_score": None}).encode()
    assert worker.Worker(store=FakeStore(record=record), llm=FakeLLM(), enabled=True).handle(unranked) == "unranked"
    done = FakeStore(record={**record, "llm_summary": "already"})
    assert worker.Worker(store=done, llm=FakeLLM(), enabled=True).handle(score_result) == "duplicate"
    store = FakeStore(record=record)
    assert worker.Worker(store=store, llm=FakeLLM(out=None), enabled=True).handle(score_result) == "no_summary"
    assert store.saved == []


def test_reasons_not_stored_yet_are_waited_for_a_few_times(score_result):
    w = worker.Worker(store=FakeStore(record=None), llm=FakeLLM(), enabled=True)
    with pytest.raises(worker.Retry):
        w.handle(score_result, delivery_attempt=1)
    assert w.handle(score_result, delivery_attempt=worker.MAX_ATTEMPTS) == "no_reasons"


def test_the_hourly_limit_per_installation(score_result, record):
    clock = [0.0]
    limit = worker.HourlyLimit(2, clock=lambda: clock[0])
    w = worker.Worker(store=FakeStore(record=record), llm=FakeLLM(), enabled=True, limit=limit)
    assert [w.handle(score_result) for _ in range(3)] == ["summarised", "summarised", "rate_limited"]
    clock[0] = 3600
    assert w.handle(score_result) == "summarised"


def test_bad_messages_are_dropped():
    w = worker.Worker(store=None, llm=None)
    assert w.handle(b"not json") == "dropped" and w.handle(b"[]") == "dropped"


def test_build_worker_is_off_without_the_flag_and_the_key(monkeypatch):
    from explainer.__main__ import build_worker
    assert build_worker({"LLM_ENABLED": "true"}).enabled is False             # no key
    assert build_worker({"ANTHROPIC_API_KEY": "k"}).enabled is False          # no flag
    assert build_worker({"LLM_ENABLED": "true", "LLM_PROVIDER": "openai_compatible"}).enabled is False  # no base url
    assert build_worker({"LLM_PROVIDER": "openai_compatible", "LLM_BASE_URL": "http://x"}).enabled is False
