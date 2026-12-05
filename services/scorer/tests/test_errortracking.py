import sys

from scorer import errortracking


def test_off_without_a_dsn_and_sentry_is_not_imported(monkeypatch):
    monkeypatch.delitem(sys.modules, "sentry_sdk", raising=False)
    assert errortracking.init({}) is False
    assert errortracking.init({"SENTRY_DSN": "  "}) is False
    assert "sentry_sdk" not in sys.modules


def test_scrub_drops_request_locals_breadcrumbs_and_extras():
    event = {"request": {"data": "pr body"}, "extra": {"title": "x"}, "user": {"id": 1}, "breadcrumbs": {"values": [1]},
             "exception": {"values": [{"stacktrace": {"frames": [{"function": "f", "vars": {"diff": "secret"}}]}}]}}
    out = errortracking.scrub(event)
    assert not {"request", "extra", "user", "breadcrumbs"} & out.keys()
    assert out["exception"]["values"][0]["stacktrace"]["frames"] == [{"function": "f"}]
