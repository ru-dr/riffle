import json
import re

import pytest
from conftest import RESULT, Msg, result, unranked

from app_github import checks
from app_github.__main__ import make_callback


@pytest.fixture
def poster(app, validate):
    return checks.Poster(app, validate)


def runs(fake):
    return list(fake.runs.values())


def test_the_fixture_follows_the_contract(validate):
    assert not list(validate.iter_errors(RESULT))
    for reason in checks.UNRANKED_TEXT:
        assert not list(validate.iter_errors(unranked(reason)))


def test_ranked_result_creates_one_neutral_check_with_the_band_only(poster, fake):
    assert poster.handle(json.dumps(RESULT).encode()) == "created"
    [run] = runs(fake)
    assert run["name"] == "Riffle" and run["head_sha"] == RESULT["head_sha"]
    assert run["status"] == "completed" and run["conclusion"] == "neutral"
    assert run["external_id"] == RESULT["delivery_id"]
    assert run["completed_at"] == "2026-11-27T12:00:00Z"
    assert run["output"]["title"] == "Review queue band: Review first"
    assert "riffle-outcome-setup-g/7/new_repos" in run["output"]["summary"]


def test_nothing_but_the_band_is_shown_on_the_pr(poster, fake):
    """ADR 0020: never the score, a chance, the reasons or the explanation on the PR."""
    poster.handle(json.dumps(RESULT).encode())
    [run] = runs(fake)
    text = run["output"]["title"] + run["output"]["summary"]
    assert RESULT["explanation"] not in text
    assert not re.search(r"\b0\.\d+|\d+(\.\d+)?\s*%", text), text
    for word in ("score", "chance", "probab", "abandon", "risk"):
        assert word not in text.lower().replace("risk first", ""), word


@pytest.mark.parametrize("reason", sorted(checks.UNRANKED_TEXT))
def test_unranked_results_get_a_neutral_check_saying_why(poster, fake, reason):
    assert poster.handle(json.dumps(unranked(reason)).encode()) == "created"
    [run] = runs(fake)
    assert run["conclusion"] == "neutral" and run["output"]["title"] == "Not ranked"
    assert checks.UNRANKED_TEXT[reason] in run["output"]["summary"]
    assert "stays in the review queue" in run["output"]["summary"]


def test_redelivery_updates_the_same_check_run(poster, fake):
    poster.handle(json.dumps(RESULT).encode())
    assert poster.handle(json.dumps(RESULT).encode()) == "updated"
    assert len(runs(fake)) == 1
    assert [c[0] for c in fake.calls if "check-runs" in c[1] and c[0] != "GET"] == ["POST", "PATCH"]


def test_a_rescore_of_the_same_commit_updates_it_and_an_older_one_is_skipped(poster, fake):
    poster.handle(json.dumps(RESULT).encode())
    newer = result(delivery_id="d2", trigger="labeled", rank_band="senior_recommended",
                   scored_at="2026-11-27T13:00:00Z")
    assert poster.handle(json.dumps(newer).encode()) == "updated"
    assert poster.handle(json.dumps(RESULT).encode()) == "stale"       # the first one, delivered again late
    [run] = runs(fake)
    assert run["external_id"] == "d2" and "Senior review recommended" in run["output"]["title"]


def test_a_new_commit_gets_its_own_check(poster, fake):
    poster.handle(json.dumps(RESULT).encode())
    poster.handle(json.dumps(result(delivery_id="d3", head_sha="b" * 40, trigger="synchronize")).encode())
    assert len(runs(fake)) == 2


def test_other_apps_checks_named_riffle_are_left_alone(poster, fake):
    fake.runs[1] = {"id": 1, "name": "Riffle", "repo": RESULT["repo"], "head_sha": RESULT["head_sha"],
                    "app": {"id": 999}, "completed_at": "2030-01-01T00:00:00Z"}
    assert poster.handle(json.dumps(RESULT).encode()) == "created"
    assert fake.runs[1].get("external_id") is None


@pytest.mark.parametrize("data", [b"not json", b"[1, 2]", json.dumps(result(rank_band="excellent")).encode(),
                                  json.dumps({"delivery_id": "x"}).encode()])
def test_bad_messages_are_dropped_without_calling_github(poster, fake, data):
    assert poster.handle(data) == "invalid"
    assert fake.calls == []


def test_github_down_redelivers(poster, fake):
    fake.fail.append((503, {}, {"message": "unavailable"}))
    with pytest.raises(checks.Retry):
        poster.handle(json.dumps(RESULT).encode())


def test_rate_limited_redelivers(poster, fake, clock):
    poster.handle(json.dumps(RESULT).encode())
    fake.fail.append((429, {"retry-after": "120"}, {}))
    with pytest.raises(checks.Retry):
        poster.handle(json.dumps(RESULT).encode())


def test_refusals_that_will_not_change_are_dropped(poster, fake):
    fake.installations.clear()                       # the App was uninstalled
    assert poster.handle(json.dumps(RESULT).encode()) == "rejected"
    fake.installations.add("48213")
    fake.fail.extend([(201, {}, {"token": "ghs_x", "expires_at": "2099-01-01T00:00:00Z"}),
                      (403, {}, {"message": "Resource not accessible by integration"})])   # no checks: write
    assert poster.handle(json.dumps(RESULT).encode()) == "rejected"


def test_callback_acks_done_and_rejected_and_nacks_retries(poster, fake):
    cb = make_callback(poster)
    m = Msg(RESULT, {"tenant_id": "48213"})
    cb(m)
    assert m.done == "ack"
    m = Msg(b"garbage")
    cb(m)
    assert m.done == "ack"
    fake.fail.append((500, {}, {}))
    m = Msg(result(delivery_id="d9"), {"tenant_id": "48213"})
    cb(m)
    assert m.done == "nack"


def test_callback_nacks_on_a_bug(fake):
    class Broken:
        def handle(self, data):
            raise KeyError("boom")
    m = Msg(RESULT)
    make_callback(Broken())(m)
    assert m.done == "nack"


# ---- the tenant's mode (org_config mode, carried on the result by the scorer)

@pytest.mark.parametrize("mode", ["shadow", "off"])
@pytest.mark.parametrize("res", [RESULT, unranked("repo_disabled")], ids=["ranked", "unranked"])
def test_shadow_and_off_post_nothing_to_github(poster, fake, validate, mode, res):
    msg = {**res, "mode": mode}
    assert not list(validate.iter_errors(msg))
    assert poster.handle(json.dumps(msg).encode()) == mode
    assert fake.calls == [] and runs(fake) == []                # no token, no check run, no comment


def test_a_mode_off_result_posts_nothing_even_without_its_mode(poster, fake):
    assert poster.handle(json.dumps(unranked("mode_off")).encode()) == "off"
    assert poster.handle(json.dumps(unranked("mode_off", mode="active")).encode()) == "off"
    assert fake.calls == []


def test_active_posts_as_before(poster, fake):
    assert poster.handle(json.dumps({**RESULT, "mode": "active"}).encode()) == "created"
    [run] = runs(fake)
    assert run["conclusion"] == "neutral" and run["output"]["title"] == "Review queue band: Review first"


def test_a_result_without_a_mode_keeps_todays_behaviour(poster, fake):
    """Older scorers, or settings the scorer could not read (it then publishes active): the check is posted."""
    assert "mode" not in RESULT
    assert poster.handle(json.dumps(RESULT).encode()) == "created"
    assert len(runs(fake)) == 1


def test_switching_to_shadow_leaves_an_earlier_check_untouched(poster, fake):
    poster.handle(json.dumps(RESULT).encode())
    calls = len(fake.calls)
    newer = result(delivery_id="d2", rank_band="senior_recommended", scored_at="2026-11-27T13:00:00Z", mode="shadow")
    assert poster.handle(json.dumps(newer).encode()) == "shadow"
    assert len(fake.calls) == calls
    [run] = runs(fake)
    assert run["external_id"] == RESULT["delivery_id"]


def test_callback_acks_a_silent_result(poster, fake):
    m = Msg({**RESULT, "mode": "shadow"}, {"tenant_id": "48213"})
    make_callback(poster)(m)
    assert m.done == "ack" and fake.calls == []
