import json
import re

import pytest
from conftest import RESULT, result, unranked

from app_github import checks, comments
from app_github.settings import CommentSettings, OFF, SettingsStore, from_config

PR = (RESULT["repo"], RESULT["pr_number"])
DASH = "https://riffle.example.com/app"


class Settings:
    def __init__(self, s=CommentSettings(enabled=True)):
        self.s = s

    def get(self, tenant):
        return self.s


@pytest.fixture
def settings():
    return Settings()


@pytest.fixture
def poster(app, validate, settings, clock):
    return checks.Poster(app, validate, commenter=comments.Commenter(app, settings, DASH, clock=clock),
                         dashboard_url=DASH)


def handle(poster, r):
    return poster.handle(json.dumps(r).encode())


def issue_calls(fake):
    return [(m, p) for m, p, _, _ in fake.calls if "/issues/" in p]


def test_first_score_creates_one_comment_with_the_band_and_a_link(poster, fake):
    handle(poster, RESULT)
    [c] = fake.comments[PR]
    assert comments.MARKER in c["body"]
    assert "**Review first**" in c["body"]
    assert f"{DASH}/i/48213/acme-corp/payments/pull/42" in c["body"]
    assert "a3f1c9e20000" in c["body"]


def test_the_check_run_links_to_the_dashboard(poster, fake):
    handle(poster, RESULT)
    [run] = fake.runs.values()
    assert run["details_url"] == f"{DASH}/i/48213/acme-corp/payments/pull/42"


def test_no_score_probability_reason_or_model_ever_in_the_comment(poster, fake):
    handle(poster, RESULT)
    body = fake.comments[PR][0]["body"]
    for k, v in RESULT.items():
        if k.startswith("p_") or k in ("rank_score",):
            assert str(v) not in body and f"{v:.0%}" not in body and f"{v * 100:.1f}" not in body
    for text in ("0.62", "62%", "41%", RESULT["model_version"], RESULT["explanation"], "merge first",
                 "score", "probab", "chance", "likely"):
        assert text.lower() not in body.lower()


def test_a_rescore_edits_the_same_comment(poster, fake):
    handle(poster, RESULT)
    handle(poster, result(delivery_id="72d3162e-cc78-11e3-81ab-4c9367dc0959", rank_band="senior_recommended",
                          head_sha="b" * 40, scored_at="2026-11-27T13:00:00Z"))
    [c] = fake.comments[PR]
    assert "Senior review recommended" in c["body"] and "bbbbbbbbbbbb" in c["body"]
    assert [m for m, _ in issue_calls(fake)].count("POST") == 1
    assert [m for m, _ in issue_calls(fake)].count("PATCH") == 1


def test_a_redelivery_does_not_edit(poster, fake):
    handle(poster, RESULT)
    handle(poster, RESULT)
    assert [m for m, _ in issue_calls(fake)].count("PATCH") == 0
    assert len(fake.comments[PR]) == 1


def test_an_older_result_never_brings_an_old_band_back(poster, fake):
    newer = result(delivery_id="72d3162e-cc78-11e3-81ab-4c9367dc0959", rank_band="senior_recommended",
                   head_sha="b" * 40, scored_at="2026-11-27T13:00:00Z")
    handle(poster, newer)
    handle(poster, RESULT)       # older, other commit: its check run is new, the comment stays
    assert "Senior review recommended" in fake.comments[PR][0]["body"]


def test_setting_off_makes_no_comment_call(app, validate, fake, clock):
    p = checks.Poster(app, validate, commenter=comments.Commenter(app, Settings(OFF), DASH, clock=clock))
    handle(p, RESULT)
    assert issue_calls(fake) == [] and len(fake.runs) == 1


def test_a_band_not_listed_gets_no_comment_and_loses_an_old_one(poster, fake, settings):
    handle(poster, RESULT)
    handle(poster, result(delivery_id="72d3162e-cc78-11e3-81ab-4c9367dc0959", rank_band="standard",
                          head_sha="b" * 40, scored_at="2026-11-27T13:00:00Z"))
    assert fake.comments[PR] == []
    settings.s = CommentSettings(enabled=True, bands=frozenset({"senior_recommended"}))
    fake.calls.clear()
    handle(poster, result(delivery_id="72d3162e-cc78-11e3-81ab-4c9367dc0960", scored_at="2026-11-27T14:00:00Z"))
    assert fake.comments[PR] == [] and all(m == "GET" for m, _ in issue_calls(fake))


def test_lasting_unranked_removes_the_comment_and_a_passing_failure_keeps_it(poster, fake):
    handle(poster, RESULT)
    handle(poster, unranked("scoring_failed", delivery_id="72d3162e-cc78-11e3-81ab-4c9367dc0959",
                            scored_at="2026-11-27T13:00:00Z"))
    assert len(fake.comments[PR]) == 1
    handle(poster, unranked("repo_disabled", delivery_id="72d3162e-cc78-11e3-81ab-4c9367dc0960",
                            scored_at="2026-11-27T14:00:00Z"))
    assert fake.comments[PR] == []


def test_missing_permission_falls_back_to_the_check_run_and_logs_once(poster, fake, clock, caplog):
    fake.forbid_comments = True
    assert handle(poster, RESULT) == "created"
    assert len(fake.runs) == 1
    fake.calls.clear()
    handle(poster, result(delivery_id="72d3162e-cc78-11e3-81ab-4c9367dc0959", head_sha="b" * 40,
                          scored_at="2026-11-27T13:00:00Z"))
    assert issue_calls(fake) == []               # not asked again within the hour
    assert sum("Pull requests: write" in r.getMessage() for r in caplog.records) == 1
    clock.t += comments.FORBIDDEN_RECHECK_SECONDS + 1
    fake.forbid_comments = False
    handle(poster, result(delivery_id="72d3162e-cc78-11e3-81ab-4c9367dc0960", head_sha="c" * 40,
                          scored_at="2026-11-27T14:00:00Z"))
    assert len(fake.comments[PR]) == 1


def test_github_down_for_the_comment_redelivers(poster, fake):
    handle(poster, RESULT)
    n = len(fake.calls)
    fake.fail = []
    orig = fake.__call__

    def flaky(method, url, headers, body):
        if "/issues/" in url:
            from app_github.github import Response
            return Response(502, {}, b'{"message": "bad gateway"}')
        return orig(method, url, headers, body)

    poster.github.transport = flaky
    with pytest.raises(checks.Retry):
        handle(poster, result(delivery_id="72d3162e-cc78-11e3-81ab-4c9367dc0959", head_sha="b" * 40,
                              scored_at="2026-11-27T13:00:00Z"))
    assert len(fake.calls) > n


def test_finds_its_comment_past_the_first_page_and_ignores_others(poster, fake):
    other = [{"id": i, "body": comments.MARKER if i == 5 else "hi", "performed_via_github_app": {"id": 1}}
             for i in range(1, 151)]       # id 5 is someone else's copy of the marker
    fake.comments[PR] = other
    handle(poster, RESULT)
    ours = [c for c in fake.comments[PR] if c["performed_via_github_app"]["id"] == int(app_id(poster))]
    assert len(ours) == 1
    fake.calls.clear()
    handle(poster, result(delivery_id="72d3162e-cc78-11e3-81ab-4c9367dc0959", head_sha="b" * 40,
                          scored_at="2026-11-27T13:00:00Z"))
    assert [m for m, _ in issue_calls(fake)].count("PATCH") == 1
    assert [m for m, _ in issue_calls(fake)].count("POST") == 0


def app_id(poster):
    return poster.github.app_id


def test_without_a_dashboard_url_there_is_no_link(app, validate, fake, clock):
    p = checks.Poster(app, validate, commenter=comments.Commenter(app, Settings(), None, clock=clock))
    handle(p, RESULT)
    assert "](" not in fake.comments[PR][0]["body"]
    assert "details_url" not in next(iter(fake.runs.values()))


# ---- settings

def test_settings_are_off_unless_turned_on():
    assert from_config(None) == OFF
    assert from_config({"schema_version": "5.3"}) == OFF
    assert from_config({"pr_output": {"post_comment": "yes"}}) == OFF
    on = from_config({"pr_output": {"post_comment": True}})
    assert on.enabled and on.bands == {"review_first", "senior_recommended"}
    assert from_config({"pr_output": {"post_comment": True, "bands_with_comment": ["standard"]}}).bands == {"standard"}
    assert from_config({"pr_output": {"post_comment": True, "bands_with_comment": ["nope"]}}) == OFF


def test_settings_store_fails_closed_and_caches():
    class Db:
        n, fail = 0, False

        def config(self, tenant):
            self.n += 1
            if self.fail:
                raise OSError("down")
            return {"pr_output": {"post_comment": True}}

    db, t = Db(), [0.0]
    s = SettingsStore(db, cache_seconds=60, now=lambda: t[0])
    assert s.get("1").enabled and s.get("1").enabled and db.n == 1
    t[0] = 61
    db.fail = True
    assert s.get("1") == OFF


def test_comment_text_is_band_only():
    body = comments.render(RESULT)
    assert re.sub(r"<!--.*?-->", "", body).count("Review first") == 1
    assert "riffle:state review_first" in body


# ---- shadow and off modes: no comment either, even with the comment turned on

@pytest.mark.parametrize("res", [{**RESULT, "mode": "shadow"}, {**RESULT, "mode": "off"}, unranked("mode_off")],
                         ids=["shadow", "off", "mode_off"])
def test_shadow_and_off_post_no_comment(poster, fake, res):
    assert handle(poster, res) in ("shadow", "off")
    assert fake.comments.get(PR) is None and issue_calls(fake) == [] and fake.calls == []


def test_switching_to_shadow_leaves_an_earlier_comment_as_it_is(poster, fake):
    handle(poster, RESULT)
    before = [dict(c) for c in fake.comments[PR]]
    calls = len(fake.calls)
    handle(poster, result(delivery_id="72d3162e-cc78-11e3-81ab-4c9367dc0959", rank_band="senior_recommended",
                          head_sha="b" * 40, scored_at="2026-11-27T13:00:00Z", mode="shadow"))
    assert len(fake.calls) == calls and fake.comments[PR] == before
