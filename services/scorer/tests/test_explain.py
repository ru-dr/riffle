"""The top SHAP reasons of a ranked score (scorer/explain.py, ADR 0034): exact for the LightGBM member, written only
after the score is stored and published, and never able to change or hold up a score."""
import copy
import json
import threading

import jsonschema
import numpy as np
import pytest

from conftest import FakeHistory, FakePublisher, FakeStore, contract
from scorer import explain, models, predict, ranking, scoring

VALIDATOR = jsonschema.Draft202012Validator(contract("explanation"),
                                            format_checker=jsonschema.Draft202012Validator.FORMAT_CHECKER)


@pytest.fixture(scope="module")
def loaded(tiny_model_dir):
    return models.Loaded(model_version="riffle-outcome-setup-g/7/new_repos", version="7",
                         variant=predict.Variant(tiny_model_dir), miner_version="7.2.2")


class Models:
    def __init__(self, current):
        self.current = current

    def for_repo(self, repo):
        return self.current


def make(fakes, current, explainer):
    return scoring.Scorer(models=Models(current), history=fakes["history"], store=fakes["store"],
                          publisher=fakes["publisher"], contracts=scoring.Contracts(),
                          now=lambda: "2026-11-27T12:00:00.000Z", explainer=explainer)


def test_shap_values_add_up_to_the_lightgbm_members_raw_scores(loaded, message, history):
    p = predict.predict(loaded.variant, history, message["row"])
    S = explain.contributions(loaded.variant, p.matrix)                 # features x classes, averaged over seeds
    seeds = loaded.variant.bundle["seeds"]
    raw = np.mean([seeds[s]["outcome"]["models"]["lgb"].predict(p.matrix, raw_score=True)[0] for s in seeds], axis=0)
    bias = np.mean([np.asarray(seeds[s]["outcome"]["models"]["lgb"].predict(p.matrix, pred_contrib=True))
                    .reshape(3, -1)[:, -1] for s in seeds], axis=0)
    np.testing.assert_allclose(S.sum(axis=0) + bias, raw, atol=1e-6)


def test_reasons_are_the_largest_contributions_to_the_rank_with_the_values_the_score_used(loaded, message, history):
    p = predict.predict(loaded.variant, history, message["row"])
    rs = explain.reasons(loaded.variant, p.matrix, p.features, top_k=5)
    assert 1 <= len(rs) <= 5
    S = explain.contributions(loaded.variant, p.matrix)
    w = (S[:, 0] - S[:, 2]) + ranking.REWORK_WEIGHT * (S[:, 1] - S[:, 2])
    largest = sorted(np.abs(w))[::-1][:len(rs)]
    np.testing.assert_allclose([abs(r["weight"]) for r in rs], largest, atol=1e-6)
    for r in rs:
        assert r["direction"] == ("raises" if r["weight"] > 0 else "lowers")
        assert r["value"] == p.features[r["feature"]]                 # point in time: the score's own inputs
        assert r["text"]


def test_a_stored_score_gets_its_explanation_after_it_is_published(fakes, loaded, message, history):
    fakes["history"] = FakeHistory(history)
    order = []
    store = fakes["store"]
    real = store.insert_explanation
    store.insert_explanation = lambda row: order.append(len(fakes["publisher"].sent)) or real(row)
    assert make(fakes, loaded, explain.Explainer(store)).handle(json.dumps(message).encode()) == "ranked"
    assert order == [2]                                  # score-results and score-log were out first
    row = store.explanations[message["delivery_id"]]
    assert [e.message for e in VALIDATOR.iter_errors(row)] == []
    assert row["model_version"] == "riffle-outcome-setup-g/7/new_repos" and row["llm_summary"] is None
    # The published score is the one an explainer-less scorer publishes; explanation stays null on the message.
    with_reasons = fakes["publisher"].sent[0][1]
    plain = {"publisher": FakePublisher(), "store": FakeStore(), "history": FakeHistory(history)}
    make(plain, loaded, None).handle(json.dumps(message).encode())
    assert plain["publisher"].sent[0][1] == with_reasons and with_reasons["explanation"] is None


def test_a_failing_explanation_changes_nothing(fakes, loaded, message):
    fakes["store"] = FakeStore(explain_fail=True)
    before = explain.EXPLAINED.labels("failed")._value.get()
    assert make(fakes, loaded, explain.Explainer(fakes["store"])).handle(json.dumps(message).encode()) == "ranked"
    assert [t for t, _, _ in fakes["publisher"].sent] == ["score-results", "score-log"]
    assert fakes["store"].rows[message["delivery_id"]]["rank_score"] is not None
    assert explain.EXPLAINED.labels("failed")._value.get() == before + 1


def test_a_slow_explanation_is_not_waited_for(fakes, loaded, message):
    gate = threading.Event()
    store = fakes["store"]
    store.insert_explanation = lambda row: gate.wait(5) or True
    ex = explain.Explainer(store, timeout=0.05)
    assert make(fakes, loaded, ex).handle(json.dumps(message).encode()) == "ranked"
    gate.set()
    ex.pool.shutdown(wait=True)


def test_unranked_and_duplicate_scores_get_no_explanation(fakes, loaded, message):
    s = make(fakes, None, explain.Explainer(fakes["store"]))
    assert s.handle(json.dumps(message).encode()) == "model_unavailable"
    assert fakes["store"].explanations == {}
    bot = copy.deepcopy(message)
    bot["delivery_id"], bot["row"]["author_is_bot"] = "bot-1", True
    s = make(fakes, loaded, explain.Explainer(fakes["store"]))
    assert s.handle(json.dumps(bot).encode()) == "not_outside_contributor"
    assert fakes["store"].explanations == {}


def test_reason_text_from_the_template_table_or_the_generic_line():
    assert explain.reason_text("ah_n", 3.0, "raises") == "Earlier PRs by this author in this repo: 3 (raised its rank)"
    assert explain.reason_text("ah_clean_rate", 0.25, "lowers") == \
        "Share of the author's earlier PRs here that landed clean: 25% (lowered its rank)"
    assert explain.reason_text("touches_migration", 1.0, "lowers").endswith(": yes (lowered its rank)")
    # null is not 0: an unknown input says so
    assert explain.reason_text("ah_clean_rate", None, "raises").endswith(": unknown (raised its rank)")
    assert explain.reason_text("max_NUC", 4.0, "raises") == "max_NUC = 4 raised its rank"
    assert explain.reason_text("change_intent", "bug_fix", "raises").endswith(": bug fix (raised its rank)")


def test_every_template_names_a_model_input():
    import outcome_features as OF
    assert set(explain.TEMPLATES) <= set(OF.FEATURES)
