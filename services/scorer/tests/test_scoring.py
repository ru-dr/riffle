"""One message through the scorer, with fakes for MLflow, the bucket, Postgres and Pub/Sub. Every message the scorer
publishes is checked against its contract."""
import json

import jsonschema
import pytest

from conftest import FakeHistory, FakePublisher, FakeStore, contract
from scorer import models, plans, predict, scoring


@pytest.fixture(scope="module")
def loaded(tiny_model_dir):
    return models.Loaded(model_version="riffle-outcome-setup-g/7/new_repos", version="7",
                         variant=predict.Variant(tiny_model_dir), miner_version="7.2.2")


class Models:
    def __init__(self, current, repo_model=None, gitonly=None):
        self.current, self.repo_model, self.gitonly = current, repo_model, gitonly

    def for_repo(self, repo, fallback=None):
        return self.repo_model or fallback or self.current

    def git_only(self):
        return self.gitonly


def make(fakes, current, **kw):
    return scoring.Scorer(models=Models(current), history=fakes["history"], store=fakes["store"],
                          publisher=fakes["publisher"], contracts=scoring.Contracts(),
                          now=lambda: "2026-11-27T12:00:00.000Z", **kw)


def check_published(publisher, delivery_id, logged=True):
    assert [t for t, _, _ in publisher.sent] == (["score-results", "score-log"] if logged else ["score-results"])
    for topic, msg, attrs in publisher.sent:
        name = topic.replace("-", "_").rstrip("s") if topic == "score-results" else "score_log"
        v = jsonschema.Draft202012Validator(contract(name), format_checker=jsonschema.Draft202012Validator.FORMAT_CHECKER)
        assert [e.message for e in v.iter_errors(msg)] == []
        assert attrs["delivery_id"] == delivery_id and attrs["schema"].startswith(f"{name}/")
    result = publisher.sent[0][1]
    ranked = result["rank_score"] is not None
    assert ranked == (result["unranked_reason"] is None) == (result["rank_band"] is not None)
    if ranked:
        assert result["model_version"] and abs(result["p_merge"] - result["p_lands_clean"] -
                                               result["p_lands_after_rework"]) < 1e-9
    return result, (publisher.sent[1][1] if logged else None)


def test_an_outside_contributors_pr_is_ranked(fakes, loaded, message, history):
    fakes["history"] = FakeHistory(history)
    out = make(fakes, loaded).handle(json.dumps(message).encode())
    assert out == "ranked"
    result, log = check_published(fakes["publisher"], message["delivery_id"])
    assert result["model_version"] == "riffle-outcome-setup-g/7/new_repos" and result["rank_mode"] == "merge_first"
    assert result["rank_band"] == "standard"            # fewer than 20 recent scores in the repo
    assert abs(result["rank_score"] - (result["p_lands_clean"] + 0.6 * result["p_lands_after_rework"])) < 1e-9
    assert result["explanation"] is None and result["layer_weight"] == 0
    assert result["miner_version"] == "7.2.2" and log["features"]["ah_n"] == 3 and len(log["features"]) == 161
    stored = fakes["store"].rows[message["delivery_id"]]
    assert stored["rank_score"] == result["rank_score"]
    assert "features" not in stored                     # the inputs go to the score log only (ADR 0024)


def test_the_band_comes_from_the_repos_recent_scores(fakes, loaded, message):
    fakes["store"] = FakeStore(recent=[0.0] * 99)      # every other PR is below: this one is in the top 5%
    make(fakes, loaded).handle(json.dumps(message).encode())
    assert fakes["publisher"].sent[0][1]["rank_band"] == "senior_recommended"


def test_a_redelivered_message_is_republished_not_rescored(fakes, loaded, message):
    s = make(fakes, loaded)
    s.handle(json.dumps(message).encode())
    first = fakes["publisher"].sent[0][1]
    fakes["publisher"].sent.clear()
    before = scoring.SCORE_LOG_DROPPED._value.get()
    assert s.handle(json.dumps(message).encode()) == "duplicate"
    # The same ScoreResult again; no score log row, as its inputs are not stored, and the loss is counted.
    assert check_published(fakes["publisher"], message["delivery_id"], logged=False)[0] == first
    assert scoring.SCORE_LOG_DROPPED._value.get() == before + 1


@pytest.mark.parametrize("change, reason", [
    (lambda m: m["row"].update(author_is_bot=True), "not_outside_contributor"),
    (lambda m: m["row"].update(author_confirmed_maintainer=True), "not_outside_contributor"),
    (lambda m: m["row"].update(pr_number=43), "invalid_input"),           # row and envelope disagree
    (lambda m: m.update(miner_version="8.0.0"), "invalid_input"),          # a miner MAJOR the model was not trained on
    (lambda m: m.pop("mined_at"), "invalid_input"),
])
def test_unranked_with_a_reason(fakes, loaded, message, change, reason):
    change(message)
    assert make(fakes, loaded).handle(json.dumps(message).encode()) == reason
    result, log = check_published(fakes["publisher"], message["delivery_id"])
    assert result["unranked_reason"] == reason and result["p_lands_clean"] is None
    assert message["delivery_id"] in fakes["store"].rows        # fail open: stored and shown, unranked


def test_no_model_yet_is_unranked_not_lost(fakes, message):
    assert make(fakes, None).handle(json.dumps(message).encode()) == "model_unavailable"
    check_published(fakes["publisher"], message["delivery_id"])


def test_a_failure_is_retried_then_stored_unranked(fakes, loaded, message):
    fakes["history"] = FakeHistory(fail=True)
    s = make(fakes, loaded)
    for attempt in (1, 2):
        with pytest.raises(scoring.Retry):
            s.handle(json.dumps(message).encode(), delivery_attempt=attempt)
        assert fakes["publisher"].sent == [] and fakes["store"].rows == {}
    assert s.handle(json.dumps(message).encode(), delivery_attempt=3) == "scoring_failed"
    check_published(fakes["publisher"], message["delivery_id"])


def test_pubsub_down_is_redelivered_and_then_republished(fakes, loaded, message):
    fakes["publisher"] = FakePublisher(fail=True)
    with pytest.raises(RuntimeError):
        make(fakes, loaded).handle(json.dumps(message).encode())
    assert message["delivery_id"] in fakes["store"].rows       # stored before publishing
    fakes["publisher"] = FakePublisher()
    assert make(fakes, loaded).handle(json.dumps(message).encode()) == "duplicate"
    check_published(fakes["publisher"], message["delivery_id"], logged=False)


def test_the_score_log_failing_never_stops_the_score(fakes, loaded, message):
    fakes["publisher"] = FakePublisher(fail_topics={"score-log"})
    before = scoring.SCORE_LOG_DROPPED._value.get()
    assert make(fakes, loaded).handle(json.dumps(message).encode()) == "ranked"
    assert [t for t, _, _ in fakes["publisher"].sent] == ["score-results"]
    assert scoring.SCORE_LOG_DROPPED._value.get() == before + 1


@pytest.mark.parametrize("data", [b"not json", b"[]", json.dumps({"delivery_id": "x"}).encode()])
def test_a_message_without_its_ids_is_dropped(fakes, loaded, data):
    assert make(fakes, loaded).handle(data) == "dropped"
    assert fakes["publisher"].sent == []


def test_a_repo_scored_by_its_own_model_says_so(fakes, loaded, message):
    repo_model = models.Loaded(model_version="riffle-outcome-acme-corp-payments/3/seen_repos", version="3",
                               variant=loaded.variant, miner_version=None, source="repo")
    s = scoring.Scorer(models=Models(loaded, repo_model), history=fakes["history"], store=fakes["store"],
                       publisher=fakes["publisher"], contracts=scoring.Contracts())
    assert s.handle(json.dumps(message).encode()) == "ranked"
    result, log = check_published(fakes["publisher"], message["delivery_id"])
    assert result["model_version"] == "riffle-outcome-acme-corp-payments/3/seen_repos"
    assert result["layer_weight"] == 1.0 and log["layer_weight"] == 1.0


# ---- plans: free gets the global model and 5 repos; pro gets the repo's own model and every repo

class Plans:
    def __init__(self, plan):
        self.plan = plan

    def get(self, tenant_id):
        return self.plan


FREE = plans.Plan("free", repo_model=False, max_repos=5,
                  ranked_repos=("o/a", "o/b", "o/c", "o/d", "acme-corp/payments"))
PRO = plans.Plan("pro", repo_model=True)


def with_plan(fakes, loaded, plan):
    repo_model = models.Loaded(model_version="riffle-outcome-acme-corp-payments/3/seen_repos", version="3",
                               variant=loaded.variant, miner_version=None, source="repo")
    return scoring.Scorer(models=Models(loaded, repo_model), history=fakes["history"], store=fakes["store"],
                          publisher=fakes["publisher"], contracts=scoring.Contracts(), plans=Plans(plan))


def test_a_free_tenant_is_scored_by_the_global_model_even_when_the_repo_has_its_own(fakes, loaded, message):
    assert with_plan(fakes, loaded, FREE).handle(json.dumps(message).encode()) == "ranked"
    result, _ = check_published(fakes["publisher"], message["delivery_id"])
    assert result["model_version"] == "riffle-outcome-setup-g/7/new_repos" and result["layer_weight"] == 0


def test_a_pro_tenant_is_scored_by_the_repos_own_model(fakes, loaded, message):
    assert with_plan(fakes, loaded, PRO).handle(json.dumps(message).encode()) == "ranked"
    result, _ = check_published(fakes["publisher"], message["delivery_id"])
    assert result["model_version"] == "riffle-outcome-acme-corp-payments/3/seen_repos"


def test_a_repo_past_the_free_limit_is_unranked_not_hidden(fakes, loaded, message):
    full = plans.Plan("free", repo_model=False, max_repos=5, ranked_repos=("o/a", "o/b", "o/c", "o/d", "o/e"))
    assert with_plan(fakes, loaded, full).handle(json.dumps(message).encode()) == "plan_limit"
    result, _ = check_published(fakes["publisher"], message["delivery_id"])
    assert result["unranked_reason"] == "plan_limit" and result["model_version"] is None
    assert message["delivery_id"] in fakes["store"].rows        # fail open: stored and shown


def test_pro_ranks_every_repo_and_free_under_its_limit_ranks_any():
    assert PRO.ranks("o/z")
    assert plans.Plan("free", False, 5, ("o/a", "o/b")).ranks("o/z")      # 2 of 5 used: room left
    assert FREE.ranks("ACME-corp/Payments") and not FREE.ranks("o/z")


class PlanRows:
    """Store.query for the plan: raises while answer is None (Postgres down)."""

    def __init__(self, answer=None):
        self.calls, self.answer = 0, answer

    def query(self, tenant_id, sql, params):
        self.calls += 1
        if self.answer is None:
            raise RuntimeError("postgres down")
        return ["plan", "repo_model", "max_repos", "ranked_repos"], [self.answer]


def test_an_unreadable_plan_scores_as_free_with_no_limit_and_is_read_again():
    s = PlanRows()
    ps = plans.PlanStore(s)
    assert ps.get("48213") == plans.UNKNOWN and ps.get("48213") == plans.UNKNOWN
    assert plans.UNKNOWN.ranks("any/repo") and not plans.UNKNOWN.repo_model
    assert s.calls == 2                                         # a failure is not cached


def test_an_unreadable_plan_still_scores_with_the_global_model(fakes, loaded, message):
    s = with_plan(fakes, loaded, None)
    s.plans = plans.PlanStore(PlanRows())
    assert s.handle(json.dumps(message).encode()) == "ranked"
    assert fakes["publisher"].sent[0][1]["model_version"] == "riffle-outcome-setup-g/7/new_repos"


def test_a_plan_is_cached_per_tenant():
    t = [0.0]
    s = PlanRows(answer=("pro", True, None, None))
    ps = plans.PlanStore(s, cache_seconds=60, now=lambda: t[0])
    assert ps.get("48213") == PRO and ps.get("48213") == PRO and s.calls == 1
    t[0] = 61
    ps.get("48213")
    assert s.calls == 2


# ---- the git-only model: rows mined without external enrichment, or whose LLM call failed

GITONLY_VERSION = "riffle-outcome-setup-g-gitonly/2/new_repos"


def gitonly_scorer(fakes, loaded, gitonly):
    return scoring.Scorer(models=Models(loaded, gitonly=gitonly), history=fakes["history"], store=fakes["store"],
                          publisher=fakes["publisher"], contracts=scoring.Contracts())


@pytest.mark.parametrize("extra, expected", [
    ({}, GITONLY_VERSION),                                              # an older pr-miner: unknown, git-only
    ({"enrichment": False, "llm_status": "off"}, GITONLY_VERSION),
    ({"enrichment": True, "llm_status": "fail"}, GITONLY_VERSION),
    ({"enrichment": True, "llm_status": "ok"}, "riffle-outcome-setup-g/7/new_repos"),
    ({"enrichment": True, "llm_status": "skipped"}, "riffle-outcome-setup-g/7/new_repos"),
])
def test_the_variant_follows_enrichment_and_llm_status(fakes, loaded, message, extra, expected):
    gitonly = models.Loaded(model_version=GITONLY_VERSION, version="2", variant=loaded.variant,
                            miner_version=None, source="gitonly")
    assert gitonly_scorer(fakes, loaded, gitonly).handle(json.dumps({**message, **extra}).encode()) == "ranked"
    result, _ = check_published(fakes["publisher"], message["delivery_id"])
    assert result["model_version"] == expected


def test_without_a_git_only_model_the_global_one_scores(fakes, loaded, message):
    msg = {**message, "enrichment": True, "llm_status": "fail"}
    assert gitonly_scorer(fakes, loaded, None).handle(json.dumps(msg).encode()) == "ranked"
    assert check_published(fakes["publisher"], message["delivery_id"])[0]["model_version"] == loaded.model_version


def test_a_bundle_trained_with_input_rules_reads_its_inputs_that_way(loaded, message, history):
    v = predict.Variant.__new__(predict.Variant)
    v.features = loaded.variant.features
    v.bundle = {**loaded.variant.bundle, "meta": {**loaded.variant.bundle["meta"], "inputs": {"variant": "gitonly"}}}
    row = {**message["row"], "semantic_risk_1to5": 5, "change_intent": "fix", "semgrep_findings_new": 3}
    assert predict.predict(loaded.variant, history, row).features["c_llm_ran"] == 1
    ruled = predict.predict(v, history, row).features
    assert ruled["c_llm_ran"] == 0
    assert all(ruled[c] is None for c in ("semantic_risk_1to5", "semgrep_findings_new") if c in v.features)
