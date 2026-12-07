"""The tenant's own ranking settings (scorer/settings.py, ADR 0036): read, cached, validated, failing open to the
defaults; and what the scorer does with them: the ranking mode, the band cut-offs and repositories turned off."""
import json

import pytest

from conftest import ROOT, FakeStore
from scorer import ranking, settings
from test_scoring import check_published, loaded, make  # noqa: F401  (loaded is a fixture)

VALIDATOR = settings.org_config_validator(ROOT / "contracts")


def doc(**over):
    d = {"schema_version": "5.1", "ranking": {"mode": "merge_first"},
         "rank_bands": {"percentile": {"senior_recommended_top_fraction": 0.05, "review_first_top_fraction": 0.2},
                        "min_scored_prs": 20}}
    for k, v in over.items():
        d[k] = v
    return d


class Rows:
    """Store.query for the settings: raises while answer is None (Postgres down)."""

    def __init__(self, answer=None):
        self.calls, self.answer = 0, answer

    def query(self, tenant_id, sql, params):
        self.calls += 1
        if self.answer is None:
            raise RuntimeError("postgres down")
        assert params == (tenant_id, tenant_id, tenant_id)
        answer = self.answer if len(self.answer) == 3 else (*self.answer, [])
        return ["config", "disabled_repos", "files"], [answer]


class Fixed:
    def __init__(self, s):
        self.s = s

    def get(self, tenant_id, repo=None):
        return self.s


# ---- reading

def test_no_row_gives_the_defaults_which_match_org_config():
    s = settings.SettingsStore(Rows((None, [])), VALIDATOR).get("48213")
    assert s == settings.DEFAULTS
    schema = json.loads((ROOT / "contracts" / "org_config.schema.json").read_text())
    rb = schema["properties"]["rank_bands"]["properties"]
    assert s.rank_mode == schema["properties"]["ranking"]["properties"]["mode"]["default"]
    assert s.senior_top == rb["percentile"]["properties"]["senior_recommended_top_fraction"]["default"]
    assert s.review_top == rb["percentile"]["properties"]["review_first_top_fraction"]["default"]
    assert s.min_scores == rb["min_scored_prs"]["default"]
    assert s.mode == schema["properties"]["mode"]["default"] == "active"


def test_a_saved_document_and_repos_turned_off_are_read():
    d = doc(ranking={"mode": "risk_first"},
            rank_bands={"percentile": {"senior_recommended_top_fraction": 0.1, "review_first_top_fraction": 0.3},
                        "min_scored_prs": 40})
    s = settings.SettingsStore(Rows((json.dumps(d), ["Acme-Corp/Payments"])), VALIDATOR).get("48213")
    assert (s.rank_mode, s.senior_top, s.review_top, s.min_scores) == ("risk_first", 0.1, 0.3, 40)
    assert not s.enabled("acme-corp/payments") and s.enabled("acme-corp/web")


@pytest.mark.parametrize("mode", ["active", "shadow", "off"])
def test_the_mode_is_read(mode):
    assert settings.SettingsStore(Rows((doc(mode=mode), [])), VALIDATOR).get("48213").mode == mode


@pytest.mark.parametrize("bad", [
    doc(ranking={"mode": "custom"}),                                             # not in the schema's enum
    doc(rank_bands={"percentile": {"senior_recommended_top_fraction": 0.5, "review_first_top_fraction": 0.2}}),
    doc(rank_bands={"min_scored_prs": 1}),                                       # below the schema's minimum
    doc(rank_bands={"mode": "absolute"}),                                        # valid, but not built here
    {"ranking": {"mode": "risk_first"}},                                         # no schema_version
    doc(mode="paused"),                                                          # not a Riffle mode
])
def test_an_invalid_document_ranks_with_the_defaults_but_keeps_repos_off(bad):
    s = settings.SettingsStore(Rows((bad, ["o/off"])), VALIDATOR).get("48213")
    assert s.rank_mode == "merge_first" and s.senior_top == 0.05 and s.min_scores == 20
    assert s.mode == "active"                                   # an invalid document never silences GitHub
    assert not s.enabled("o/off")


def test_an_unreadable_row_gives_the_defaults_and_is_read_again():
    r = Rows()
    st = settings.SettingsStore(r, VALIDATOR)
    assert st.get("48213") == settings.DEFAULTS and st.get("48213") == settings.DEFAULTS
    assert r.calls == 2                                         # a failure is not cached


def test_settings_are_cached_per_tenant():
    t = [0.0]
    r = Rows((doc(), []))
    st = settings.SettingsStore(r, VALIDATOR, cache_seconds=60, now=lambda: t[0])
    st.get("48213"), st.get("48213")
    assert r.calls == 1
    st.get("99")
    assert r.calls == 2
    t[0] = 61
    st.get("48213")
    assert r.calls == 3


# ---- riffle.yml files merged per repo

MARKS = settings.marks(VALIDATOR.schema)


def files(org=None, **repos):
    out = [{"repo": "acme/.github", "scope": "org", "config": org}] if org is not None else []
    return out + [{"repo": f"acme/{k}", "scope": "repo", "config": v} for k, v in repos.items()]


def test_the_schema_marks_are_found():
    assert "/organization" in MARKS.org_only and "/dashboard" in MARKS.org_only
    assert "/commands/override" in MARKS.org_only
    assert "/scope/quiet_authors" in MARKS.union and "/floors/paths" in MARKS.union
    assert MARKS.locked_default == ("/organization", "/llm/provider", "/llm/send")


def test_merge_order_defaults_dashboard_org_then_repo():
    dash = doc(ranking={"mode": "merge_first"})
    org = {"schema_version": "5.2", "ranking": {"mode": "risk_first"}, "rank_bands": {"min_scored_prs": 30}}
    repo = {"schema_version": "5.2", "rank_bands": {"min_scored_prs": 50}}
    st = settings.SettingsStore(Rows((dash, [], files(org, web=repo))), VALIDATOR)
    web, api = st.get("48213", "Acme/Web"), st.get("48213", "acme/api")
    assert (web.rank_mode, web.min_scores, web.senior_top) == ("risk_first", 50, 0.05)   # repo over org over dashboard
    assert (api.rank_mode, api.min_scores) == ("risk_first", 30)                          # no repo file: the org's
    assert st.get("48213").min_scores == 30                                              # no repo: dashboard + org


def test_files_without_a_dashboard_document():
    web = {"schema_version": "5.2", "ranking": {"mode": "risk_first"}}
    st = settings.SettingsStore(Rows((None, [], files(None, web=web))), VALIDATOR)
    assert st.get("48213", "acme/web").rank_mode == "risk_first"
    assert st.get("48213", "acme/api") == settings.DEFAULTS


def test_org_only_keys_are_ignored_in_a_repo_file():
    org = {"schema_version": "5.2", "organization": {"label_prefix": "org"}}
    repo = {"schema_version": "5.2", "organization": {"label_prefix": "repo"}, "dashboard": {"x": 1},
            "commands": {"override": {"enabled": False}}}
    merged = settings.resolve(None, org, repo, MARKS)
    assert merged["organization"] == {"label_prefix": "org"} and "dashboard" not in merged
    assert "override" not in merged.get("commands", {})


def test_locked_keys_are_restored_from_before_the_repo_file():
    org = {"schema_version": "5.2", "organization": {"locked_keys": ["/rank_bands/min_scored_prs"]},
           "rank_bands": {"min_scored_prs": 30}, "llm": {"provider": "none"}}
    repo = {"schema_version": "5.2", "rank_bands": {"min_scored_prs": 99}, "llm": {"provider": "hosted"},
            "ranking": {"mode": "risk_first"}}
    merged = settings.resolve(None, org, repo, MARKS)
    assert merged["rank_bands"]["min_scored_prs"] == 30          # locked by the org file
    assert merged["llm"]["provider"] == "hosted"                 # the org's list replaced the default one
    assert merged["ranking"]["mode"] == "risk_first"
    by_default = settings.resolve(None, {"schema_version": "5.2", "llm": {"provider": "none"}},
                                  {"schema_version": "5.2", "llm": {"provider": "hosted", "send": "x"}}, MARKS)
    assert by_default["llm"] == {"provider": "none"}             # /llm/provider and /llm/send locked by default


def test_union_arrays_add_and_other_arrays_replace():
    org = {"schema_version": "5.2", "scope": {"quiet_authors": ["bot-a"], "quiet_title_keywords": ["wip"]},
           "rank_bands": {"x": [1, 2]}}
    repo = {"schema_version": "5.2", "scope": {"quiet_authors": ["bot-b", "bot-a"]}, "rank_bands": {"x": [3]}}
    merged = settings.resolve(None, org, repo, MARKS)
    assert merged["scope"]["quiet_authors"] == ["bot-a", "bot-b"]
    assert merged["scope"]["quiet_title_keywords"] == ["wip"]
    assert merged["rank_bands"]["x"] == [3]


def test_a_file_that_breaks_the_merge_is_dropped_repo_first_then_org():
    dash = doc(rank_bands={"percentile": {"senior_recommended_top_fraction": 0.05,
                                          "review_first_top_fraction": 0.2}, "min_scored_prs": 40})
    org = {"schema_version": "5.2", "ranking": {"mode": "risk_first"}}
    bad_repo = {"schema_version": "5.2", "rank_bands": {"percentile": {"senior_recommended_top_fraction": 0.5}}}
    st = settings.SettingsStore(Rows((dash, [], files(org, web=bad_repo))), VALIDATOR)
    web = st.get("48213", "acme/web")
    assert (web.rank_mode, web.senior_top, web.min_scores) == ("risk_first", 0.05, 40)   # org kept, repo dropped
    bad_org = {"schema_version": "5.2", "rank_bands": {"percentile": {"review_first_top_fraction": 0.01}}}
    st = settings.SettingsStore(Rows((dash, [], files(bad_org))), VALIDATOR)
    assert st.get("48213", "acme/web").min_scores == 40                                  # dashboard only


def test_per_repo_settings_share_one_read():
    r = Rows((doc(), [], files(None, web={"schema_version": "5.2", "ranking": {"mode": "risk_first"}})))
    st = settings.SettingsStore(r, VALIDATOR)
    assert st.get("48213", "acme/web").rank_mode == "risk_first"
    assert st.get("48213", "acme/api").rank_mode == "merge_first"
    st.get("48213", "acme/web")
    assert r.calls == 1


# ---- ranking

def test_modes():
    assert ranking.rank("merge_first", 0.5, 0.3, 0.9) == (pytest.approx(0.68), "merge_first")
    assert ranking.rank("risk_first", 0.5, 0.3, 0.25) == (pytest.approx(0.2), "risk_first")
    assert ranking.rank("risk_first", 0.5, 0.3, None) == (pytest.approx(0.68), "merge_first")   # falls back


def test_bands_follow_the_settings():
    recent = [i / 100 for i in range(100)]                     # 0.00 .. 0.99
    assert ranking.band(0.97, recent) == "senior_recommended"   # 2% above
    assert ranking.band(0.97, recent, senior_top=0.01) == "review_first"
    assert ranking.band(0.85, recent, senior_top=0.01, review_top=0.1) == "standard"
    assert ranking.band(0.85, recent, senior_top=0.01, review_top=0.2) == "review_first"
    assert ranking.band(0.99, recent[:30], min_scores=40) == "standard"    # too few scores yet
    assert ranking.band(0.99, recent[:30], min_scores=30) == "senior_recommended"
    assert ranking.band(0.99, recent, senior_top=0.0) == "review_first"    # 0: nobody is senior


# ---- the scorer with settings

def test_a_repo_turned_off_is_stored_and_shown_unranked(fakes, loaded, message):
    off = settings.Settings(disabled_repos=frozenset({message["repo"].lower()}))
    assert make(fakes, loaded, settings=Fixed(off)).handle(json.dumps(message).encode()) == "repo_disabled"
    result, log = check_published(fakes["publisher"], message["delivery_id"])
    assert result["unranked_reason"] == "repo_disabled" and result["rank_score"] is None
    assert log["unranked_reason"] == "repo_disabled"
    assert message["delivery_id"] in fakes["store"].rows        # fail open: stored and shown, never hidden


def test_risk_first_ranks_by_merge_times_breakage(fakes, loaded, message):
    s = make(fakes, loaded, settings=Fixed(settings.Settings(rank_mode="risk_first")))
    assert s.handle(json.dumps(message).encode()) == "ranked"
    result, _ = check_published(fakes["publisher"], message["delivery_id"])
    assert result["rank_mode"] == "risk_first"
    assert result["rank_score"] == pytest.approx(result["p_merge"] * result["p_label_bad"])


def test_the_tenants_band_cut_offs_are_used(fakes, loaded, message):
    fakes["store"] = FakeStore(recent=[0.0] * 9 + [1.0])        # one of ten other PRs above: 10%
    make(fakes, loaded).handle(json.dumps(message).encode())
    assert fakes["publisher"].sent[0][1]["rank_band"] == "standard"      # defaults: fewer than 20 scores
    fakes["publisher"].sent.clear()
    wide = settings.Settings(senior_top=0.05, review_top=0.5, min_scores=10)
    make(fakes, loaded, settings=Fixed(wide)).handle(json.dumps({**message, "delivery_id": "d-2"}).encode())
    assert fakes["publisher"].sent[0][1]["rank_band"] == "review_first"


def test_the_scorer_ranks_with_the_repos_settings(fakes, loaded, message):
    class PerRepo:
        def get(self, tenant_id, repo=None):
            return settings.Settings(rank_mode="risk_first" if repo == message["repo"] else "merge_first")
    assert make(fakes, loaded, settings=PerRepo()).handle(json.dumps(message).encode()) == "ranked"
    assert fakes["publisher"].sent[0][1]["rank_mode"] == "risk_first"


def test_unreadable_settings_still_rank_with_the_defaults(fakes, loaded, message):
    s = make(fakes, loaded, settings=settings.SettingsStore(Rows(), VALIDATOR))
    assert s.handle(json.dumps(message).encode()) == "ranked"
    assert fakes["publisher"].sent[0][1]["rank_mode"] == "merge_first"


# ---- mode: shadow and off

def test_active_results_say_so(fakes, loaded, message):
    make(fakes, loaded).handle(json.dumps(message).encode())
    assert check_published(fakes["publisher"], message["delivery_id"])[0]["mode"] == "active"


def test_shadow_scores_logs_and_stores_exactly_as_active(fakes, loaded, message, history):
    from conftest import FakeHistory, FakePublisher, FakeStore
    out = {}
    for mode in ("active", "shadow"):
        fakes.update(store=FakeStore(), publisher=FakePublisher(), history=FakeHistory(history))
        s = make(fakes, loaded, settings=Fixed(settings.Settings(mode=mode)))
        assert s.handle(json.dumps(message).encode()) == "ranked"
        out[mode] = (*check_published(fakes["publisher"], message["delivery_id"]),
                     fakes["store"].rows[message["delivery_id"]])
    (a_res, a_log, a_row), (s_res, s_log, s_row) = out["active"], out["shadow"]
    assert s_res["mode"] == "shadow" and a_res["mode"] == "active"
    assert {**s_res, "mode": "active"} == a_res                 # same rank, band and predictions
    assert s_log == a_log and s_row == a_row                    # the score log and Postgres row do not change


def test_off_stores_the_pr_unranked_mode_off_and_still_logs_it(fakes, loaded, message):
    s = make(fakes, loaded, settings=Fixed(settings.Settings(mode="off")))
    assert s.handle(json.dumps(message).encode()) == "mode_off"
    result, log = check_published(fakes["publisher"], message["delivery_id"])
    assert result["unranked_reason"] == "mode_off" and result["rank_score"] is None and result["mode"] == "off"
    assert log["unranked_reason"] == "mode_off"
    assert message["delivery_id"] in fakes["store"].rows        # fail open: stored and listed, unranked


def test_a_mode_off_result_republished_after_turning_riffle_on_still_says_off(fakes, loaded, message):
    class Switch:
        mode = "off"

        def get(self, tenant_id, repo=None):
            return settings.Settings(mode=self.mode)
    sw = Switch()
    s = make(fakes, loaded, settings=sw)
    s.handle(json.dumps(message).encode())
    sw.mode = "active"
    fakes["publisher"].sent.clear()
    assert s.handle(json.dumps(message).encode()) == "duplicate"
    assert fakes["publisher"].sent[0][1]["mode"] == "off"


def test_unreadable_settings_keep_todays_behaviour_mode_active(fakes, loaded, message):
    s = make(fakes, loaded, settings=settings.SettingsStore(Rows(), VALIDATOR))
    s.handle(json.dumps(message).encode())
    assert fakes["publisher"].sent[0][1]["mode"] == "active"


def test_the_mode_merges_from_riffle_yml_per_repo():
    org = {"schema_version": "5.4", "mode": "shadow"}
    repo = {"schema_version": "5.4", "mode": "off"}
    st = settings.SettingsStore(Rows((doc(mode="active"), [], files(org, web=repo))), VALIDATOR)
    assert st.get("48213", "acme/web").mode == "off"            # repo file over org file over dashboard
    assert st.get("48213", "acme/api").mode == "shadow"         # no repo file: the org's
    assert st.get("48213").mode == "shadow"


def test_a_repo_file_in_shadow_reaches_the_result(fakes, loaded, message):
    repo = {"schema_version": "5.4", "mode": "shadow"}
    rows = Rows((None, [], [{"repo": message["repo"], "scope": "repo", "config": repo}]))
    s = make(fakes, loaded, settings=settings.SettingsStore(rows, VALIDATOR))
    assert s.handle(json.dumps(message).encode()) == "ranked"
    assert fakes["publisher"].sent[0][1]["mode"] == "shadow"
