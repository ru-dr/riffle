"""One "Ask AI" request through the explainer with fakes: every gate that keeps the LLM off, the one path that writes,
idempotency and regenerate (ADR 0038)."""
import copy
import threading
import time

from conftest import fake_client
from explainer import llm, worker


class FakeStore:
    def __init__(self, opted_in=True, record=None, conflict=False):
        self.opted, self.record, self.saved, self.conflict = opted_in, record, [], conflict

    def opted_in(self, tenant_id):
        return self.opted

    def explanation(self, tenant_id, delivery_id):
        return copy.deepcopy(self.record)

    def save_summary(self, tenant, delivery, summary, checklist, model, overwrite=False):
        if self.conflict:                         # another pod wrote first
            self.record = {**self.record, "llm_summary": "theirs", "llm_checklist": [], "llm_model": "m",
                           "llm_at": "2026-12-03T10:00:00+00:00"}
            return None
        if self.record["llm_summary"] is not None and not overwrite:
            return None
        self.saved.append((tenant, delivery, summary, checklist, model, overwrite))
        self.record = {**self.record, "llm_summary": summary, "llm_checklist": checklist, "llm_model": model,
                       "llm_at": "2026-12-03T11:00:00+00:00"}
        return "2026-12-03T11:00:00+00:00"


class FakeLLM:
    def __init__(self, out=llm.Summary("Lands rarely here.", ["Check tests"], "claude-sonnet-5-5"), delay=0.0):
        self.out, self.calls, self.delay = out, [], delay

    def summarise(self, record, facts):
        self.calls.append((record, facts))
        time.sleep(self.delay)
        return self.out


class FakeGitHub:
    def __init__(self, fail=False):
        self.fail = fail

    def pr_facts(self, *a):
        if self.fail:
            raise RuntimeError("github down")
        return {"title": "t", "changed_files": 1, "additions": 1, "deletions": 0, "diff": "a.py"}


def on(record, **kw):
    store, model = FakeStore(record=record, **{k: v for k, v in kw.items() if k in ("opted_in", "conflict")}), \
        kw.get("llm", FakeLLM())
    return worker.Worker(store=store, llm=model, github=kw.get("github"), enabled=True,
                         limit=kw.get("limit")), store, model


def test_off_by_default_nothing_is_read_or_sent():
    assert worker.Worker(store=None, llm=None).explain("48213", "d-1").result == "disabled"


def test_an_installation_that_did_not_opt_in_sends_nothing(record):
    w, store, model = on(record, opted_in=False)
    assert w.explain("48213", "d-1").result == "not_opted_in"
    assert model.calls == [] and store.saved == []


def test_ask_ai_writes_and_returns_a_summary(record):
    w, store, model = on(record, github=FakeGitHub())
    out = w.explain("48213", "d-1")
    assert out.result == "summarised"
    assert out.summary == {"delivery_id": "d-1", "summary": "Lands rarely here.", "checklist": ["Check tests"],
                           "model": "claude-sonnet-5-5", "at": "2026-12-03T11:00:00+00:00", "cached": False}
    assert store.saved == [("48213", "d-1", "Lands rarely here.", ["Check tests"], "claude-sonnet-5-5", False)]
    assert model.calls[0][1]["title"] == "t"


def test_a_second_ask_returns_the_stored_summary_without_calling_the_llm(record):
    w, store, model = on(record)
    first = w.explain("48213", "d-1")
    second = w.explain("48213", "d-1")
    assert second.result == "cached" and second.summary["summary"] == first.summary["summary"]
    assert second.summary["cached"] is True and len(model.calls) == 1


def test_regenerate_calls_again_and_replaces_it(record):
    w, store, model = on({**record, "llm_summary": "old", "llm_checklist": [], "llm_model": "m", "llm_at": None})
    out = w.explain("48213", "d-1", regenerate=True)
    assert out.result == "summarised" and out.summary["summary"] == "Lands rarely here."
    assert store.saved[0][-1] is True and len(model.calls) == 1


def test_two_clicks_at_once_make_one_llm_call(record):
    w, store, model = on(record, llm=FakeLLM(delay=0.2))
    results = []
    threads = [threading.Thread(target=lambda: results.append(w.explain("48213", "d-1").result)) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert sorted(results) == ["cached", "summarised"] and len(model.calls) == 1


def test_written_by_another_pod_meanwhile_returns_theirs(record):
    w, store, model = on(record, conflict=True)
    out = w.explain("48213", "d-1")
    assert out.result == "cached" and out.summary["summary"] == "theirs"


def test_github_down_still_summarises_the_reasons(record):
    w, store, model = on(record, github=FakeGitHub(fail=True))
    assert w.explain("48213", "d-1").result == "summarised" and model.calls[0][1] is None


def test_no_reasons_and_failed_calls_write_nothing(record):
    w, store, model = on(None)
    assert w.explain("48213", "d-1").result == "no_reasons" and model.calls == []
    w, store, model = on(record, llm=FakeLLM(out=None))
    assert w.explain("48213", "d-1").result == "no_summary" and store.saved == []


def test_a_number_not_in_the_input_is_not_stored(record):
    """ADR 0020's numbers_grounded check, through the real Claude client with a fake API."""
    client, _ = fake_client(answer={"summary": "It lands 97% of the time.", "checklist": []})
    w, store, model = on(record, llm=llm.Claude(client=client))
    out = w.explain("48213", "d-1")
    assert out.result == "no_summary" and out.summary is None and store.saved == []


def test_a_grounded_answer_from_the_real_client_is_stored(record):
    client, _ = fake_client(answer={"summary": "Only 25% of the author's earlier PRs landed clean.",
                                    "checklist": ["Check the 3 files"]})
    w, store, model = on(record, llm=llm.Claude(client=client))
    assert w.explain("48213", "d-1").result == "summarised" and len(store.saved) == 1


def test_the_hourly_limit_per_installation(record):
    clock = [0.0]
    limit = worker.HourlyLimit(2, clock=lambda: clock[0])
    w, store, model = on(record, limit=limit)
    results = [w.explain("48213", "d-1", regenerate=True).result for _ in range(3)]
    assert results == ["summarised", "summarised", "rate_limited"]
    assert w.explain("48213", "d-1").result == "cached"         # a stored summary needs no call, so no limit
    assert w.explain("99", "d-1", regenerate=True).result == "summarised"   # per installation
    clock[0] = 3600
    assert w.explain("48213", "d-1", regenerate=True).result == "summarised"


def test_build_worker_is_off_without_the_flag_and_the_key(monkeypatch):
    from explainer.__main__ import build_worker
    assert build_worker({"LLM_ENABLED": "true"}).enabled is False             # no key
    assert build_worker({"ANTHROPIC_API_KEY": "k"}).enabled is False          # no flag
    assert build_worker({"LLM_ENABLED": "true", "LLM_PROVIDER": "openai_compatible"}).enabled is False  # no base url
    assert build_worker({"LLM_PROVIDER": "openai_compatible", "LLM_BASE_URL": "http://x"}).enabled is False


# --- An account's own endpoint (Settings > AI enrichment) -----------------------------------------------------------

from explainer import store as store_mod  # noqa: E402


class OwnStore(FakeStore):
    def __init__(self, own=None, fail=False, **kw):
        super().__init__(**kw)
        self.own, self.fail = own, fail

    def own_llm(self, tenant_id):
        if self.fail:
            raise LookupError("no key")
        return self.own


def own_worker(store, default=None):
    made = []

    def client(own, timeout):
        made.append((own, timeout))
        return FakeLLM(llm.Summary("Own words.", ["Check it"], own.model))
    w = worker.Worker(store=store, llm=default or FakeLLM(), enabled=True, own_client=client, own_timeout=12.0)
    return w, made


def test_an_account_with_its_own_endpoint_is_summarised_by_it(record):
    own = store_mod.OwnLLM("https://llm.example/v1", "acme-model", "sk-secret")
    w, made = own_worker(OwnStore(own=own, record=record), default=(default := FakeLLM()))
    out = w.explain("t1", record["delivery_id"])
    assert out.result == "summarised" and out.summary["model"] == "acme-model"
    assert made == [(own, 12.0)] and default.calls == []


def test_without_its_own_endpoint_the_installation_model_answers(record):
    w, made = own_worker(OwnStore(own=None, record=record), default=(default := FakeLLM()))
    assert w.explain("t1", record["delivery_id"]).result == "summarised"
    assert made == [] and len(default.calls) == 1


def test_an_unusable_own_endpoint_never_falls_back_to_another_model(record):
    w, made = own_worker(OwnStore(fail=True, record=record), default=(default := FakeLLM()))
    assert w.explain("t1", record["delivery_id"]).result == "no_summary"
    assert made == [] and default.calls == []


def test_own_settings_needs_provider_endpoint_and_model():
    rules = lambda **e: {"model": {"enrichment": e}}  # noqa: E731
    assert store_mod.own_settings(rules(llm_provider="own", llm_endpoint=" https://x/v1 ", llm_model="m")) == ("https://x/v1", "m")
    assert store_mod.own_settings(rules(llm_provider="hosted", llm_endpoint="https://x", llm_model="m")) is None
    assert store_mod.own_settings(rules(llm_provider="own", llm_endpoint="", llm_model="m")) is None
    assert store_mod.own_settings(None) is None and store_mod.own_settings({"model": "x"}) is None


def test_the_key_is_never_in_the_repr():
    assert "sk-secret" not in repr(store_mod.OwnLLM("https://x", "m", "sk-secret"))
