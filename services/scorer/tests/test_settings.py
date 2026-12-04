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
        assert params == (tenant_id, tenant_id)
        return ["config", "disabled_repos"], [self.answer]


class Fixed:
    def __init__(self, s):
        self.s = s

    def get(self, tenant_id):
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


def test_a_saved_document_and_repos_turned_off_are_read():
    d = doc(ranking={"mode": "risk_first"},
            rank_bands={"percentile": {"senior_recommended_top_fraction": 0.1, "review_first_top_fraction": 0.3},
                        "min_scored_prs": 40})
    s = settings.SettingsStore(Rows((json.dumps(d), ["Acme-Corp/Payments"])), VALIDATOR).get("48213")
    assert (s.rank_mode, s.senior_top, s.review_top, s.min_scores) == ("risk_first", 0.1, 0.3, 40)
    assert not s.enabled("acme-corp/payments") and s.enabled("acme-corp/web")


@pytest.mark.parametrize("bad", [
    doc(ranking={"mode": "custom"}),                                             # not in the schema's enum
    doc(rank_bands={"percentile": {"senior_recommended_top_fraction": 0.5, "review_first_top_fraction": 0.2}}),
    doc(rank_bands={"min_scored_prs": 1}),                                       # below the schema's minimum
    doc(rank_bands={"mode": "absolute"}),                                        # valid, but not built here
    {"ranking": {"mode": "risk_first"}},                                         # no schema_version
])
def test_an_invalid_document_ranks_with_the_defaults_but_keeps_repos_off(bad):
    s = settings.SettingsStore(Rows((bad, ["o/off"])), VALIDATOR).get("48213")
    assert s.rank_mode == "merge_first" and s.senior_top == 0.05 and s.min_scores == 20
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


def test_unreadable_settings_still_rank_with_the_defaults(fakes, loaded, message):
    s = make(fakes, loaded, settings=settings.SettingsStore(Rows(), VALIDATOR))
    assert s.handle(json.dumps(message).encode()) == "ranked"
    assert fakes["publisher"].sent[0][1]["rank_mode"] == "merge_first"
