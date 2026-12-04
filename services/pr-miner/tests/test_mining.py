"""The pr-miner end to end on a local 'GitHub' (a bare repo), with the real repo miner library: no network."""
import json

import pytest

from conftest import FakeApp, FakePublisher, commit, event, git, pr_object
from pr_miner import mining
from pr_miner.github_app import GitHubError
from pr_miner.workspace import Workspace


def _settings():
    import config
    st = config.Settings()
    st.enable_github_api = False      # the miner's own API calls (timeline, account age) stay off in tests
    st.github_token, st.github_tokens = None, ()
    st.workers = 1
    return st


def _miner(tmp_path, origin, app=None, publisher=None, library=None, **kw):
    import library as real_library
    ws = Workspace(str(tmp_path / "cache"), remote_url=lambda repo: origin["bare"])
    return mining.Miner(app=app or FakeApp(pr_object(origin)), workspace=ws, publisher=publisher or FakePublisher(),
                        contracts=mining.Contracts(), library=library or real_library,
                        settings_factory=_settings, now=lambda: "2025-01-12T00:01:00Z", **kw)


def _data(e):
    return json.dumps(e).encode()


def test_an_opened_pr_is_mined_and_published(tmp_path, origin):
    pub = FakePublisher()
    m = _miner(tmp_path, origin, publisher=pub)
    assert m.handle(_data(event(origin))) == "published"
    (msg, attrs), = pub.sent
    assert attrs == {"tenant_id": "48213", "delivery_id": event(origin)["delivery_id"],
                     "ordering_key": "48213/acme/payments#7"}
    assert m.contracts.problems(msg) == []
    row = msg["row"]
    assert msg["head_sha"] == row["head_sha"] == origin["head"]
    assert row["repo"] == "acme/payments" and row["pr_number"] == 7
    assert row["base_sha"] == origin["base"] and row["open_snapshot"] == "exact"
    assert row["NF"] == 1 and row["LA"] == 2
    assert msg["disabled_sources"] == ["llm", "semgrep", "osv"]
    # open: no outcome; the LLM is never called
    assert row["label_bad"] is None and row["merged_at"] is None and row["semantic_risk_1to5"] is None
    assert row["concurrent_open_prs_same_files"] == 0             # the open-PR list held only this PR
    import version
    assert msg["miner_version"] == version.__version__


def test_the_same_delivery_is_published_again_not_mined_again(tmp_path, origin):
    pub, app = FakePublisher(), FakeApp(pr_object(origin))
    m = _miner(tmp_path, origin, app=app, publisher=pub)
    assert m.handle(_data(event(origin))) == "published"
    assert m.handle(_data(event(origin)), delivery_attempt=2) == "duplicate"
    assert app.tokens == 1
    assert pub.sent[0][0] == pub.sent[1][0]


def test_a_second_pr_reuses_the_clone_and_reads_new_commits(tmp_path, origin):
    m = _miner(tmp_path, origin)
    assert m.handle(_data(event(origin))) == "published"
    # main moves on in 'GitHub'; the next event fetches it and the setup is refreshed, not rebuilt
    commit(origin["work"], "third (#3)", {"src/c.py": "z = 3\n"}, "2025-01-13T00:00:00Z")
    git(origin["work"], "push", "-q", origin["bare"], "main")
    first = m.setups[("48213", "acme/payments")]
    assert m.handle(_data(event(origin, "synchronize", delivery="d2"))) == "published"
    again = m.setups[("48213", "acme/payments")]
    assert again is not first and again.ref_tips != first.ref_tips
    assert 3 in {p["number"] for p in again.merged_prs}


@pytest.mark.parametrize("action", ["edited", "labeled", "ci_completed"])
def test_only_code_changing_actions_are_mined(tmp_path, origin, action):
    pub = FakePublisher()
    assert _miner(tmp_path, origin, publisher=pub).handle(_data(event(origin, action))) == "skipped_action"
    assert pub.sent == []


def test_closed_and_missing_prs_are_skipped(tmp_path, origin):
    assert _miner(tmp_path, origin, app=FakeApp(pr_object(origin, "closed"))).handle(_data(event(origin))) \
        == "skipped_closed"

    class Gone(FakeApp):
        def get(self, token, path, params=None):
            raise GitHubError("gone", 404)
    assert _miner(tmp_path, origin, app=Gone()).handle(_data(event(origin))) == "skipped_not_found"


def test_bad_messages_are_dropped(tmp_path, origin):
    m = _miner(tmp_path, origin)
    assert m.handle(b"not json") == "dropped"
    assert m.handle(_data({"delivery_id": "x"})) == "dropped"
    bad = event(origin)
    bad["head_sha"] = "nothex"
    assert m.handle(_data(bad)) == "dropped"


def test_a_transient_failure_is_retried_then_fails_open(tmp_path, origin):
    m = _miner(tmp_path, origin, app=FakeApp(error=GitHubError("rate limited", 429)))
    with pytest.raises(mining.Retry):
        m.handle(_data(event(origin)), delivery_attempt=1)
    assert m.handle(_data(event(origin)), delivery_attempt=3) == "failed"


def test_a_head_that_never_arrives_fails_open(tmp_path, origin):
    pr = pr_object(origin)
    e = event(origin)
    e["head_sha"] = "f" * 40               # not in 'GitHub'
    m = _miner(tmp_path, origin, app=FakeApp(pr))
    with pytest.raises(mining.Retry):
        m.handle(_data(e), delivery_attempt=1)
    assert m.handle(_data(e), delivery_attempt=3) == "failed"


class FakeLibrary:
    DISABLED_SOURCES = ("llm", "semgrep", "osv")

    def __init__(self, row):
        self.row = row

    def prepare_repo(self, *a, **k):
        return object()

    def mine_open_pr(self, *a, **k):
        return self.row


def test_a_row_that_breaks_its_contract_is_not_published(tmp_path, origin):
    pub = FakePublisher()
    m = _miner(tmp_path, origin, publisher=pub, library=FakeLibrary({"repo": "acme/payments", "pr_number": 7}))
    assert m.handle(_data(event(origin))) == "invalid_output"
    assert pub.sent == []


def test_no_diff_publishes_nothing(tmp_path, origin):
    pub = FakePublisher()
    assert _miner(tmp_path, origin, publisher=pub, library=FakeLibrary(None)).handle(_data(event(origin))) == "no_diff"
    assert pub.sent == []


def test_a_publish_failure_propagates_and_nothing_is_marked_done(tmp_path, origin):
    m = _miner(tmp_path, origin, publisher=FakePublisher(fail=True))
    with pytest.raises(RuntimeError):
        m.handle(_data(event(origin)))
    assert m.ws.published(event(origin)["delivery_id"]) is None


def test_history_rows_come_from_the_state_dir(tmp_path, origin):
    m = _miner(tmp_path, origin)
    state = m.ws.state_dir("48213", "acme/payments")
    with open(f"{state}/{mining.HISTORY_FILE}", "w") as fh:
        fh.write(json.dumps({"repo": "acme/payments", "pr_number": 1}) + "\n")
        fh.write(json.dumps({"repo": "other/repo", "pr_number": 2}) + "\n")
        fh.write("{torn\n")
    assert m.history_rows(state, "acme/payments") == [{"repo": "acme/payments", "pr_number": 1}]
    assert m.history_rows(m.ws.state_dir("48213", "acme/other"), "acme/other") is None
