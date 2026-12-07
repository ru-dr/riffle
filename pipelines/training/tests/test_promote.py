"""promote.py against a fake MLflow registry: a better version is promoted and the old one kept as @previous, a
worse one is rejected and @champion stays, a repo model must beat the global model on the same rows, a global model
waits for its gates, old versions are pruned but never the champion, previous or the newest, and rollback works."""
import os
import sys
import time
from types import SimpleNamespace

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "outcome"))
import promote as P  # noqa: E402

DAY_MS = 86400 * 1000


class Page(list):
    token = None


class FakeRegistry:
    def __init__(self):
        self.models = {}         # name -> {version: SimpleNamespace}
        self.aliases = {}        # (name, alias) -> version
        self.deleted_runs = []

    def add(self, name, version, tags=None, age_days=0, run_id=None):
        v = SimpleNamespace(name=name, version=str(version), tags=dict(tags or {}), aliases=[],
                            creation_timestamp=int(time.time() * 1000 - age_days * DAY_MS), run_id=run_id)
        self.models.setdefault(name, {})[str(version)] = v
        return v

    def _sync(self):
        for vs in self.models.values():
            for v in vs.values():
                v.aliases = [a for (n, a), ver in self.aliases.items() if n == v.name and ver == v.version]

    # the MlflowClient methods promote.py uses
    def search_registered_models(self, filter_string, max_results, page_token):
        return Page(SimpleNamespace(name=n) for n in self.models if n.startswith(P.PREFIX))

    def search_model_versions(self, filter_string, max_results, page_token):
        # Like MLflow's: a search result does not carry the version's aliases (get_model_version_by_alias does).
        name = filter_string.split("'")[1]
        return Page(SimpleNamespace(**{**vars(v), "aliases": []}) for v in self.models.get(name, {}).values())

    def get_model_version_by_alias(self, name, alias):
        self._sync()
        if (name, alias) not in self.aliases:
            raise LookupError(alias)
        return self.models[name][self.aliases[(name, alias)]]

    def set_registered_model_alias(self, name, alias, version):
        self.aliases[(name, alias)] = str(version)

    def delete_registered_model_alias(self, name, alias):
        self.aliases.pop((name, alias), None)

    def set_model_version_tag(self, name, version, key, value):
        self.models[name][str(version)].tags[key] = value

    def delete_model_version(self, name, version):
        del self.models[name][str(version)]

    def delete_run(self, run_id):
        self.deleted_runs.append(run_id)


G = P.GLOBAL_MODEL
REPO = "riffle-outcome-acme-corp-payments"


@pytest.fixture
def reg():
    r = FakeRegistry()
    r.add(G, 1, {"new_repos_val_skill": "0.22", "gates": "passed"})
    r.set_registered_model_alias(G, "champion", 1)
    return r


def actions(plans, model):
    return [(k, v) for p in plans if p.model == model for k, v, _ in p.actions]


def test_a_better_global_version_is_promoted_and_the_old_kept_as_previous(reg):
    reg.add(G, 2, {"new_repos_val_skill": "0.24", "gates": "passed"})
    P.run(reg, do_apply=True)
    assert reg.aliases[(G, "champion")] == "2" and reg.aliases[(G, "previous")] == "1"
    assert reg.models[G]["2"].tags["promotion"] == "promoted" and reg.models[G]["2"].tags["replaces"] == "1"


def test_a_worse_version_is_rejected_and_the_champion_stays(reg):
    reg.add(G, 2, {"new_repos_val_skill": "0.20", "gates": "passed"})
    P.run(reg, do_apply=True)
    assert reg.aliases[(G, "champion")] == "1" and (G, "previous") not in reg.aliases
    assert reg.models[G]["2"].tags["promotion"] == "rejected" and "below" in reg.models[G]["2"].tags["reason"]


def test_a_tiny_drop_within_the_gate_tolerance_is_promoted(reg):
    reg.add(G, 2, {"new_repos_val_skill": str(0.22 - P.MAX_SKILL_DROP / 2), "gates": "passed"})
    assert actions(P.run(reg, do_apply=False), G) == [("promote", "2")]


def test_a_global_version_waits_for_its_gates(reg):
    reg.add(G, 2, {"new_repos_val_skill": "0.30"})               # a trainer run: no bias gates yet
    assert actions(P.run(reg, do_apply=True), G) == [("hold", "2")]
    assert reg.aliases[(G, "champion")] == "1" and "promotion" not in reg.models[G]["2"].tags


def test_the_git_only_global_model_is_promoted_as_the_global_one(reg):
    gitonly = G + "-gitonly"
    reg.add(gitonly, 1, {"new_repos_val_skill": "0.18"})          # no gates yet: held, as the global model
    assert actions(P.run(reg, do_apply=True), gitonly) == [("hold", "1")]
    reg.add(gitonly, 2, {"new_repos_val_skill": "0.19", "gates": "passed"})
    assert ("promote", "2") in actions(P.run(reg, do_apply=True), gitonly)


def test_a_repo_model_must_beat_the_global_model_on_the_same_rows(reg):
    reg.add(REPO, 1, {"seen_repos_val_skill": "0.25", "champion_on_the_same_rows_val_skill": "0.27"})
    P.run(reg, do_apply=True)
    assert (REPO, "champion") not in reg.aliases                # the global model keeps scoring this repo
    reg.add(REPO, 2, {"seen_repos_val_skill": "0.31", "champion_on_the_same_rows_val_skill": "0.27"})
    P.run(reg, do_apply=True)
    assert reg.aliases[(REPO, "champion")] == "2"


def test_a_new_repo_version_must_also_beat_the_repos_own_champion(reg):
    reg.add(REPO, 1, {"seen_repos_val_skill": "0.35", "champion_on_the_same_rows_val_skill": "0.27"})
    P.run(reg, do_apply=True)
    reg.add(REPO, 2, {"seen_repos_val_skill": "0.30", "champion_on_the_same_rows_val_skill": "0.27"})
    P.run(reg, do_apply=True)
    assert reg.aliases[(REPO, "champion")] == "1" and reg.models[REPO]["2"].tags["promotion"] == "rejected"


def test_a_version_without_a_skill_is_rejected(reg):
    reg.add(REPO, 1, {})
    assert actions(P.run(reg, do_apply=False), REPO) == [("reject", "1")]


def test_the_champion_and_previous_are_never_candidates(reg):
    reg.add(G, 2, {"new_repos_val_skill": "0.25", "gates": "passed"})
    P.run(reg, do_apply=True)                                   # v2 champion, v1 previous
    reg.add(G, 3, {"new_repos_val_skill": "0.26", "gates": "passed"})
    plans = P.run(reg, do_apply=True)
    assert actions(plans, G) == [("promote", "3")]               # v1 and v2 untouched
    assert "promotion" not in reg.models[G]["1"].tags


def test_only_the_newest_undecided_version_is_a_candidate(reg):
    reg.add(G, 2, {"new_repos_val_skill": "0.30", "gates": "passed"})
    reg.add(G, 3, {"new_repos_val_skill": "0.25", "gates": "passed"})
    P.run(reg, do_apply=True)
    assert reg.aliases[(G, "champion")] == "3" and reg.models[G]["2"].tags["promotion"] == "superseded"


def test_old_versions_are_pruned_but_never_champion_previous_or_the_newest(reg):
    reg.models[G]["1"].creation_timestamp -= 400 * DAY_MS      # the champion is very old
    for v in range(2, 10):
        reg.add(G, v, {"promotion": "rejected"}, age_days=200 - v, run_id=f"run{v}")
    reg.set_registered_model_alias(G, "previous", 2)
    P.run(reg, do_apply=True)
    assert sorted(reg.models[G], key=int) == ["1", "2", "5", "6", "7", "8", "9"]   # 3, 4 old and not needed
    assert reg.deleted_runs == ["run3", "run4"]


def test_recent_versions_are_never_pruned(reg):
    for v in range(2, 12):
        reg.add(G, v, {"promotion": "rejected"}, age_days=5)
    P.run(reg, do_apply=True)
    assert len(reg.models[G]) == 11


def test_rollback_moves_champion_back_to_previous(reg):
    reg.add(G, 2, {"new_repos_val_skill": "0.24", "gates": "passed"})
    P.run(reg, do_apply=True)
    P.rollback(reg, G)
    assert reg.aliases[(G, "champion")] == "1" and (G, "previous") not in reg.aliases
    assert reg.models[G]["2"].tags["promotion"] == "rolled back"


def test_without_apply_nothing_changes(reg):
    reg.add(G, 2, {"new_repos_val_skill": "0.30", "gates": "passed"})
    reg.add(G, 3, {}, age_days=400)
    plans = P.run(reg, do_apply=False)
    assert actions(plans, G) and reg.aliases[(G, "champion")] == "1" and "3" in reg.models[G]
