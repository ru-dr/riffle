"""promote.py and the model lifecycle (ADR 0037): a repo model follows its tenant's rules (the riffle_lifecycle tag
health.py keeps), and the champion goes back to @previous when its live numbers (also written by health.py) are worse
than its validation by more than the rule allows, on enough outcomes and recent enough. Not enough data does
nothing; the global model follows the platform's rule only."""
import json
import os
import sys
import time
from types import SimpleNamespace

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_promote import REPO, FakeRegistry, P, actions  # noqa: E402

G = P.GLOBAL_MODEL


class LifecycleRegistry(FakeRegistry):
    """The fake with registered-model tags and tag deletion, which the lifecycle reads and writes."""

    def __init__(self):
        super().__init__()
        self.model_tags = {}

    def get_registered_model(self, name):
        return SimpleNamespace(name=name, tags=dict(self.model_tags.get(name, {})))

    def set_registered_model_tag(self, name, key, value):
        self.model_tags.setdefault(name, {})[key] = value

    def delete_model_version_tag(self, name, version, key):
        self.models[name][str(version)].tags.pop(key, None)


def live(skill, outcomes, hours_ago=1.0):
    return {"live_skill": str(skill), "live_outcomes": str(outcomes), "live_window_days": "14",
            "live_checked_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - hours_ago * 3600))}


@pytest.fixture
def reg():
    """A repo model with v2 serving (validation skill 0.30) and v1 as @previous."""
    r = LifecycleRegistry()
    r.add(G, 1, {"new_repos_val_skill": "0.22", "gates": "passed"})
    r.set_registered_model_alias(G, "champion", 1)
    r.add(REPO, 1, {"seen_repos_val_skill": "0.28", "promotion": "promoted"})
    r.add(REPO, 2, {"seen_repos_val_skill": "0.30", "promotion": "promoted", "replaces": "1"})
    r.set_registered_model_alias(REPO, "champion", 2)
    r.set_registered_model_alias(REPO, "previous", 1)
    return r


def test_a_champion_doing_worse_live_is_rolled_back(reg):
    reg.models[REPO]["2"].tags.update(live(0.20, 400))       # 0.10 below its validation skill; the limit is 0.05
    reg.models[REPO]["1"].tags.update(live(0.25, 300))       # numbers from its own earlier time as champion
    assert actions(P.run(reg, do_apply=True), REPO) == [("rollback", "2")]
    assert reg.aliases[(REPO, "champion")] == "1" and (REPO, "previous") not in reg.aliases
    tags = reg.models[REPO]["2"].tags
    assert tags["promotion"] == "rolled back" and "live skill 0.2000" in tags["rollback_reason"]
    assert "live_skill" not in reg.models[REPO]["1"].tags   # measured afresh, never judged on old numbers


def test_too_few_outcomes_is_not_enough_data(reg):
    reg.models[REPO]["2"].tags.update(live(0.0, 199))        # min_outcomes is 200
    assert actions(P.run(reg, do_apply=True), REPO) == []
    assert reg.aliases[(REPO, "champion")] == "2"


def test_stale_or_missing_live_numbers_do_nothing(reg):
    reg.models[REPO]["2"].tags.update(live(0.0, 5000, hours_ago=72))
    assert actions(P.run(reg, do_apply=False), REPO) == []
    reg.models[REPO]["2"].tags.pop("live_skill")
    assert actions(P.run(reg, do_apply=False), REPO) == []


def test_a_small_live_drop_within_the_rule_keeps_the_champion(reg):
    reg.models[REPO]["2"].tags.update(live(0.27, 400))       # 0.03 below; the limit is 0.05
    assert actions(P.run(reg, do_apply=False), REPO) == []


def test_the_tenants_rule_is_read_from_the_model_tag(reg):
    reg.models[REPO]["2"].tags.update(live(0.27, 400))
    reg.set_registered_model_tag(REPO, P.POLICY_TAG, json.dumps(
        {"auto_rollback": {"max_skill_drop": 0.01, "min_outcomes": 100}}))
    assert actions(P.run(reg, do_apply=False), REPO) == [("rollback", "2")]
    reg.set_registered_model_tag(REPO, P.POLICY_TAG, json.dumps({"auto_rollback": {"enabled": False}}))
    reg.models[REPO]["2"].tags.update(live(0.0, 5000))
    assert actions(P.run(reg, do_apply=False), REPO) == []


def test_no_previous_means_hold_not_rollback(reg):
    reg.delete_registered_model_alias(REPO, "previous")
    reg.models[REPO]["2"].tags.update(live(0.0, 5000))
    assert actions(P.run(reg, do_apply=True), REPO) == [("hold", "2")]
    assert reg.aliases[(REPO, "champion")] == "2"


def test_a_rollback_run_leaves_the_candidate_for_the_next_run(reg):
    reg.models[REPO]["2"].tags.update(live(0.10, 400))
    reg.add(REPO, 3, {"seen_repos_val_skill": "0.40"})
    assert actions(P.run(reg, do_apply=True), REPO) == [("rollback", "2")]
    assert "promotion" not in reg.models[REPO]["3"].tags
    assert actions(P.run(reg, do_apply=True), REPO) == [("promote", "3")]


def test_the_global_model_is_rolled_back_only_when_the_platform_says_so(monkeypatch):
    r = LifecycleRegistry()
    r.add(G, 1, {"new_repos_val_skill": "0.22", "gates": "passed"})
    r.add(G, 2, {"new_repos_val_skill": "0.24", "gates": "passed", "replaces": "1", **live(0.05, 5000)})
    r.set_registered_model_alias(G, "champion", 2)
    r.set_registered_model_alias(G, "previous", 1)
    r.set_registered_model_tag(G, P.POLICY_TAG, json.dumps({"auto_rollback": {"enabled": True}}))  # ignored
    monkeypatch.delenv("RIFFLE_GLOBAL_AUTO_ROLLBACK", raising=False)
    assert actions(P.run(r, do_apply=False), G) == []
    monkeypatch.setenv("RIFFLE_GLOBAL_AUTO_ROLLBACK", "1")
    assert actions(P.run(r, do_apply=False), G) == [("rollback", "2")]


def test_the_tenants_promotion_rule_applies_to_its_repo_model(reg):
    reg.add(REPO, 3, {"seen_repos_val_skill": "0.29"})        # 0.01 below the champion's 0.30
    assert actions(P.run(reg, do_apply=False), REPO) == [("reject", "3")]
    reg.set_registered_model_tag(REPO, P.POLICY_TAG, json.dumps({"promotion": {"max_skill_drop": 0.02}}))
    assert actions(P.run(reg, do_apply=False), REPO) == [("promote", "3")]


def test_a_badly_calibrated_candidate_is_rejected(reg):
    reg.add(REPO, 3, {"seen_repos_val_skill": "0.35", "seen_repos_val_calibration_error": "0.05"})
    assert actions(P.run(reg, do_apply=True), REPO) == [("reject", "3")]
    assert "calibration error 0.0500" in reg.models[REPO]["3"].tags["reason"]
    reg.add(REPO, 4, {"seen_repos_val_skill": "0.35", "seen_repos_val_calibration_error": "0.05"})
    reg.set_registered_model_tag(REPO, P.POLICY_TAG, json.dumps({"promotion": {"calibration_limit": None}}))
    assert actions(P.run(reg, do_apply=False), REPO) == [("promote", "4")]
