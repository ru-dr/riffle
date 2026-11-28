"""The scorer without a registry or real boosters: a stub bundle stands in for the model files."""
from __future__ import annotations

import json
import os
import sys

import numpy as np
import pandas as pd
import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(
    os.path.dirname(os.path.abspath(__file__))))), "pipelines", "training"))

from riffle_scorer import bundle as B  # noqa: E402
from riffle_scorer import features as F  # noqa: E402
from riffle_scorer.registry import ModelNotAvailable, Registry, model_name  # noqa: E402
from riffle_scorer.service import Scorer  # noqa: E402

FEATURES = ("LA", "LD", "NF", "ND", "EXP", "c_churn", "c_delete_share", "ah_n", "ah_merged", "ah_clean_rate",
            "rh90_n", "rh90_nowhere_rate", "rh_open_now", "rh180_ft_n")
HISTORY = ("ah_n", "ah_merged", "ah_clean_rate", "rh90_n", "rh90_nowhere_rate", "rh_open_now", "rh180_ft_n")


def a_row(**over):
    """A full row: every model feature this service does not build itself, as the miner's output provides them."""
    row = {"repo": "o/r", "pr_number": 7, "head_sha": "abc123", "created_at": "2026-11-01T10:00:00Z",
           "LA": 120, "LD": 30, "NF": 4, "ND": 2, "EXP": 11,
           "ah_n": 3, "ah_merged": 2, "ah_clean_rate": 0.55, "rh90_n": 180, "rh90_nowhere_rate": 0.31,
           "rh_open_now": 42, "rh180_ft_n": 25}
    row.update(over)
    return row


class StubBundle(B.Bundle):
    """A bundle whose probabilities come from a formula, so the service can be tested without boosters."""

    def __init__(self):
        meta = {"features": list(FEATURES), "name": "stub", "seeds": {"0": {}}}
        super().__init__(name="stub", path="-", meta=meta, encoder=B.Encoder({}, FEATURES, ()), seeds={0: {}})


def fake_predict(bundle, X):
    n = len(X)
    base = np.clip(np.c_[0.5 - X["ah_clean_rate"].fillna(0) / 4, np.full(n, 0.3),
                         0.2 + X["rh90_nowhere_rate"].fillna(0) / 2], 1e-3, None)
    P = base / base.sum(1, keepdims=True)
    R = np.tile(np.array([0.4, 0.1, 0.2, 0.1, 0.2]), (n, 1))
    return P, R, {t: np.full(n, 0.01) for t in B.BINARY_TASKS}


@pytest.fixture
def scorer(monkeypatch):
    monkeypatch.setattr(B, "predict", fake_predict)
    import riffle_scorer.service as S

    monkeypatch.setattr(S.bundle_mod, "predict", fake_predict)
    s = Scorer(registry=Registry(tracking_uri="stub://", client=object()))
    monkeypatch.setattr(s.registry, "load", lambda repo: (
        StubBundle(), type("R", (), dict(name="riffle-outcome-o-r", version="4", alias="champion",
                                         source="tenant", path="-", cached=True))(), "seen_repos"))
    return s


def test_a_good_row_comes_back_with_every_contract_column(scorer):
    out = scorer.score([a_row()], request_id="req-1")
    assert out["request_id"] == "req-1"
    assert out["model"]["name"] == "riffle-outcome-o-r" and out["model"]["source"] == "tenant"
    r = out["results"][0]
    assert r["scored"] and r["repo"] == "o/r" and r["pr_number"] == 7 and r["head_sha"] == "abc123"
    assert abs(sum(r["outcome"][k] for k in ("p_clean", "p_rework", "p_nowhere")) - 1) < 1e-5   # 6 dp in the JSON
    assert abs(sum(r["nowhere_reason"].values()) - 1) < 1e-5
    assert r["outcome"]["top"] in ("lands_clean", "lands_after_rework", "goes_nowhere")
    assert set(r["labels"]) == {"p_label_merged", "p_label_rework", "p_label_abandoned", "p_label_duplicate",
                                "p_label_unwanted", "p_label_ci_technical", "p_label_bad", "p_label_revert",
                                "p_label_hotfix", "p_label_szz_bug", "p_label_bad_miner"}
    assert r["latency_ms"] >= 0


def test_a_row_without_history_is_refused_not_scored_on_zeros(scorer):
    row = a_row()
    row.pop("ah_merged")
    row.pop("rh90_n")
    out = scorer.score([row])
    r = out["results"][0]
    assert r["scored"] is False and "ah_merged" in r["error"] and "rh90_n" in r["error"]


def test_a_row_missing_a_miner_column_is_refused_too(scorer):
    row = a_row()
    row.pop("LD")
    assert scorer.score([row])["results"][0]["error"].endswith("LD")


def test_the_service_lists_what_it_needs(scorer):
    want = scorer.required_fields("o/r")
    assert want["model"]["name"] == "riffle-outcome-o-r"
    assert "LA" in want["required"] and "ah_n" in want["history"] and "c_churn" in want["derived_here"]


def test_one_bad_row_does_not_stop_the_others(scorer):
    rows = [a_row(pr_number=1), {"repo": "o/r", "pr_number": 2}, a_row(pr_number=3)]
    out = scorer.score(rows)
    assert [r["scored"] for r in out["results"]] == [True, False, True]
    assert [r["pr_number"] for r in out["results"]] == [1, 2, 3]


def test_a_row_for_another_repo_is_refused(scorer):
    out = scorer.score([a_row(), a_row(repo="other/repo", pr_number=9)])
    assert out["results"][1]["scored"] is False and "not this request's repo" in out["results"][1]["error"]


def test_scoring_failure_fails_open_row_by_row(scorer, monkeypatch):
    import riffle_scorer.service as S

    monkeypatch.setattr(S.bundle_mod, "predict", lambda *a: (_ for _ in ()).throw(ValueError("booster is broken")))
    out = scorer.score([a_row()])
    assert out["results"][0]["scored"] is False and "booster is broken" in out["results"][0]["error"]


def test_no_model_at_all_is_an_error_for_the_caller(scorer, monkeypatch):
    monkeypatch.setattr(scorer.registry, "load", lambda repo: (_ for _ in ()).throw(ModelNotAvailable("no champion")))
    with pytest.raises(ModelNotAvailable):
        scorer.score([a_row()])


# ---------------------------------------------------------------- features
def test_the_callers_history_survives_the_shared_feature_code():
    rows = [a_row()]
    d = F.build(rows, FEATURES)
    for c in HISTORY:
        assert float(d.loc[0, c]) == pytest.approx(float(rows[0][c])), c
    assert float(d.loc[0, "c_churn"]) == 150          # the shared code still builds the consolidated columns
    assert float(d.loc[0, "c_delete_share"]) == pytest.approx(30 / 150)


def test_history_rebuilt_from_a_single_row_would_have_been_wrong():
    """Without the overwrite the caller's 3 earlier PRs read as none: the reason the overwrite exists."""
    import outcome_features as OF

    raw = pd.DataFrame([a_row()])
    for c in ("outcome_3class", "closed_at", "observed_through", "author_email"):
        raw[c] = np.nan
    rebuilt = OF.build_features(raw)
    assert float(rebuilt.loc[0, "ah_n"]) == 0 or pd.isna(rebuilt.loc[0, "ah_n"])


def test_missing_fields_names_what_is_missing():
    assert F.missing_fields({"repo": "o/r", "pr_number": 1, "created_at": "x"}, ("ah_n",)) == ["ah_n"]
    assert "created_at" in F.missing_fields({"repo": "o/r", "pr_number": 1, "ah_n": 2}, ("ah_n",))


def test_required_fields_is_the_model_minus_what_the_service_builds():
    want = F.required_fields(FEATURES)
    assert want[:3] == F.IDENTIFIERS
    assert "LA" in want and "ah_n" in want                       # the miner's columns and the history
    assert not set(want) & set(F.DERIVED)                        # c_churn and friends are built here


def test_a_null_value_is_a_real_blank_but_an_absent_key_is_a_mistake():
    row = a_row()
    row["EXP"] = None                                            # the miner saw nothing: a blank the model knows
    assert F.missing_fields(row, FEATURES) == []
    del row["EXP"]
    assert F.missing_fields(row, FEATURES) == ["EXP"]


def test_a_partial_row_is_allowed_only_when_asked_for():
    row = {"repo": "o/r", "pr_number": 7, "created_at": "2026-11-01T10:00:00Z",
           **{c: 1 for c in F.history_columns(FEATURES)}}
    assert F.missing_fields(row, FEATURES) == ["LA", "LD", "NF", "ND", "EXP"]
    assert F.missing_fields(row, FEATURES, allow_partial=True) == []


# ---------------------------------------------------------------- registry
def test_model_name_slugs_the_repo():
    assert model_name("facebook/react", "riffle-outcome-{owner}-{repo}") == "riffle-outcome-facebook-react"
    assert model_name("My Org/Some.Repo", "riffle-outcome-{owner}-{repo}") == "riffle-outcome-my-org-some.repo"


class FakeClient:
    """Stands in for MlflowClient: champions is {model name: version}."""

    def __init__(self, champions):
        self.champions, self.calls = champions, 0

    def get_model_version_by_alias(self, name, alias):
        self.calls += 1
        if name not in self.champions:
            raise RuntimeError("RESOURCE_DOES_NOT_EXIST")
        return type("V", (), {"version": self.champions[name]})()


def a_registry(tmp_path, champions, **kw):
    client = FakeClient(champions)
    reg = Registry(tracking_uri="stub://", cache_dir=str(tmp_path / "cache"), client=client, **kw)
    downloads = []

    def fetch(uri, target):
        downloads.append(uri)
        for name in ("new_repos", "seen_repos"):
            os.makedirs(os.path.join(target, name), exist_ok=True)
            json.dump({"features": list(FEATURES), "seeds": {}},
                      open(os.path.join(target, name, "meta.json"), "w", encoding="utf-8"))

    reg.fetch = fetch
    return reg, client, downloads


def test_a_repo_with_its_own_champion_gets_it(tmp_path):
    reg, _, _ = a_registry(tmp_path, {"riffle-outcome-o-r": "4", "riffle-outcome-setup-g": "1"})
    got = reg.resolve("o/r")
    assert (got.name, got.version, got.source) == ("riffle-outcome-o-r", "4", "tenant")
    assert reg.bundle_name(got) == "seen_repos"


def test_a_repo_without_one_falls_back_to_the_global_model(tmp_path):
    reg, _, _ = a_registry(tmp_path, {"riffle-outcome-setup-g": "9"})
    got = reg.resolve("o/r")
    assert (got.name, got.version, got.source) == ("riffle-outcome-setup-g", "9", "global")
    assert reg.bundle_name(got) == "new_repos"           # calibrated on repos it had not seen


def test_no_champion_anywhere_raises(tmp_path):
    reg, _, _ = a_registry(tmp_path, {})
    with pytest.raises(ModelNotAvailable):
        reg.resolve("o/r")


def test_a_version_is_downloaded_once_and_cached(tmp_path):
    reg, _, downloads = a_registry(tmp_path, {"riffle-outcome-setup-g": "9"})
    assert reg.resolve("o/r").cached is False
    reg._versions.clear()
    assert reg.resolve("o/r").cached is True
    assert downloads == ["models:/riffle-outcome-setup-g/9"]


def test_the_alias_is_looked_up_again_after_its_ttl(tmp_path):
    reg, client, _ = a_registry(tmp_path, {"riffle-outcome-setup-g": "9"}, champion_ttl=1000)
    reg.resolve("o/r")
    reg.resolve("o/r")
    assert client.calls == 2                              # one miss for the tenant model, one hit for the global
    reg.champion_ttl = 0
    reg.resolve("o/r")
    assert client.calls == 4


def test_reload_forgets_the_alias_and_the_loaded_bundles(tmp_path):
    reg, client, _ = a_registry(tmp_path, {"riffle-outcome-setup-g": "9"}, champion_ttl=1000)
    reg.resolve("o/r")
    before = client.calls
    reg.reload()
    reg.resolve("o/r")
    assert client.calls > before and reg.loaded() == []


def test_an_interrupted_download_is_fetched_again(tmp_path):
    reg, _, downloads = a_registry(tmp_path, {"riffle-outcome-setup-g": "9"})
    got = reg.resolve("o/r")
    os.remove(os.path.join(got.path, ".complete"))
    reg._versions.clear()
    assert reg.resolve("o/r").cached is False
    assert len(downloads) == 2


def test_a_forced_bundle_wins(tmp_path, monkeypatch):
    monkeypatch.setenv("RIFFLE_BUNDLE", "new_repos")
    reg, _, _ = a_registry(tmp_path, {"riffle-outcome-o-r": "4"})
    assert reg.bundle_name(reg.resolve("o/r")) == "new_repos"


def test_a_folder_with_one_bundle_is_used_as_it_is(tmp_path):
    reg, _, _ = a_registry(tmp_path, {"riffle-outcome-o-r": "4"})
    got = reg.resolve("o/r")
    os.remove(os.path.join(got.path, "seen_repos", "meta.json"))
    os.rmdir(os.path.join(got.path, "seen_repos"))
    assert reg.bundle_name(got) == "new_repos"


def test_a_version_nested_under_an_artifact_path_is_still_found(tmp_path):
    """MLflow may hand back the bundles one level down; the loader looks for the meta.json rather than assume."""
    reg, _, _ = a_registry(tmp_path, {"riffle-outcome-setup-g": "9"})

    def nested(uri, target):
        inner = os.path.join(target, "model", "new_repos")
        os.makedirs(inner, exist_ok=True)
        json.dump({"features": list(FEATURES), "seeds": {}},
                  open(os.path.join(inner, "meta.json"), "w", encoding="utf-8"))

    reg.fetch = nested
    got = reg.resolve("o/r")
    assert reg.bundle_name(got) == "new_repos"
    assert reg.discover(got.path)["new_repos"].endswith(os.path.join("model", "new_repos"))


def test_a_version_with_no_bundle_at_all_is_refused(tmp_path):
    reg, _, _ = a_registry(tmp_path, {"riffle-outcome-setup-g": "9"})
    reg.fetch = lambda uri, target: os.makedirs(os.path.join(target, "empty"), exist_ok=True)
    with pytest.raises(ModelNotAvailable):
        reg.bundle_name(reg.resolve("o/r"))
