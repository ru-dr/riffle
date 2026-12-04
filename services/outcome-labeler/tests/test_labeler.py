"""The labeler with fakes for GitHub and Postgres: every label comes from the repo miner's own code."""
import json

import pytest

from conftest import MERGE_SHA, OWN, REPO, ROOT, TENANT, Msg, event, pr42, utc
from outcome_labeler import miner
from outcome_labeler.__main__ import Handler
from outcome_labeler.labeler import WRITTEN, columns

ROW = (TENANT, REPO, 42)
REVERT = "e1" + "0" * 38
HOTFIX = "e2" + "0" * 38


def closed(rig):
    lab, gh, store, clock = rig
    gh.ci_by_sha[MERGE_SHA] = (None, None)          # the merge commit's CI has not finished at close
    lab.handle(event("pr_closed"))
    return store.mined.get(ROW)


def test_a_merged_pr_gets_its_merge_labels_and_open_windows(rig):
    row = closed(rig)
    assert set(row) == set(WRITTEN)
    assert row["label_merged"] is True and row["label_rework"] is False and row["outcome_3class"] == "lands_clean"
    assert row["merged_at"] == utc("2026-11-25T16:40:00Z") and row["observed_through"] == utc("2026-11-25T16:40:00Z")
    # nothing observed yet: no CI verdict is not a pass, and the windows are open
    assert row["label_ci_fail"] is None and row["ci_observed"] is False and row["ci_fail_flaky_only"] is None
    assert row["label_revert"] is False and row["revert_window_closed"] is False and row["label_bad_observed"] is False
    assert row["days_to_revert"] is None and row["label_szz_bug"] is None and row["szz_window_closed"] is None
    s = rig[2].states[ROW]
    assert s.own_commits == OWN and s.changed_files == ["src/payments/webhook.py", "CHANGELOG.md"] and not s.settled


def test_the_written_columns_are_mined_prs_columns():
    sql = (ROOT / "infra" / "db" / "migrations" / "20261129000001_mined_prs.sql").read_text()
    for c in WRITTEN:
        assert f'"{c}"' in sql, c


def test_a_revert_three_days_later_is_label_revert(rig):
    lab, gh, store, clock = rig
    closed(rig)
    clock.set("2026-11-28T16:40:00Z")
    gh.add_commit(REVERT, 'Revert "Add retry to payment webhook handler"\n\nReverts acme-corp/payments#42',
                  "2026-11-28T16:40:00Z", ["src/payments/webhook.py"])
    lab.handle(event("push", commit_shas=[REVERT]))
    row = store.mined[ROW]
    assert row["days_to_revert"] == 3.0 and row["label_revert"] is True and row["label_bad"] is True
    assert row["observed_through"] == utc("2026-11-28T16:40:00Z")


def test_a_later_revert_does_not_replace_the_first(rig):
    lab, gh, store, clock = rig
    closed(rig)
    gh.add_commit(REVERT, "Revert \"Add retry to payment webhook handler\"", "2026-11-28T16:40:00Z", [])
    gh.add_commit("e3" + "0" * 38, "Revert \"Add retry to payment webhook handler\"", "2026-12-20T16:40:00Z", [])
    lab.handle(event("push", commit_shas=["e3" + "0" * 38]))
    lab.handle(event("push", commit_shas=[REVERT]))
    lab.handle(event("push", commit_shas=["e3" + "0" * 38]))     # a redelivery
    assert store.mined[ROW]["days_to_revert"] == 3.0


def test_commits_that_are_not_its_revert(rig):
    lab, gh, store, clock = rig
    closed(rig)
    gh.add_commit("e4" + "0" * 38, "Revert \"Something else (#7)\"", "2026-11-27T00:00:00Z", [])
    gh.add_commit("e5" + "0" * 38, "Fix flaky test, see #42", "2026-11-27T00:00:00Z", [])
    gh.add_commit("e6" + "0" * 38, "Revert \"Add retry to payment webhook handler\"", "2026-11-24T00:00:00Z", [])
    gh.add_commit(OWN[0], "Revert \"Add retry to payment webhook handler\"", "2026-11-26T00:00:00Z", [])
    lab.handle(event("push", commit_shas=["e4" + "0" * 38, "e5" + "0" * 38, "e6" + "0" * 38, OWN[0]]))
    row = store.mined[ROW]
    assert row["days_to_revert"] is None and row["label_revert"] is False


def test_a_hotfix_on_the_same_code_within_a_week(rig):
    lab, gh, store, clock = rig
    closed(rig)
    gh.add_commit(HOTFIX, "hotfix: payments webhook retries forever", "2026-11-27T16:40:00Z",
                  ["src/payments/webhook.py"])
    gh.add_commit("e7" + "0" * 38, "hotfix: changelog", "2026-11-26T16:40:00Z", ["CHANGELOG.md"])
    lab.handle(event("push", commit_shas=["e7" + "0" * 38, HOTFIX]))
    row = store.mined[ROW]
    assert row["days_to_hotfix"] == 2.0 and row["label_hotfix"] is True and row["label_bad"] is True


def test_no_commit_is_read_when_nothing_merged_recently(rig):
    lab, gh, store, clock = rig
    lab.handle(event("push", commit_shas=[REVERT]))
    assert gh.reads == []


def test_ci_on_the_merge_commit(rig):
    lab, gh, store, clock = rig
    closed(rig)
    gh.ci_by_sha[MERGE_SHA] = ("failure", "success")
    lab.handle(event("check_suite"))
    row = store.mined[ROW]
    assert row["label_ci_fail"] is True and row["ci_observed"] is True and row["label_bad"] is True
    assert row["label_ci_fail_optional"] is False and row["ci_fail_flaky_only"] is False
    assert ("ci", MERGE_SHA, True) in gh.reads                     # push runs only, as the miner reads it
    gh.ci_by_sha[MERGE_SHA] = (None, None)                         # later unreadable: the verdict stays
    lab.handle(event("check_suite"))
    assert store.mined[ROW]["label_ci_fail"] is True


def test_a_check_suite_on_another_commit_reads_nothing(rig):
    lab, gh, store, clock = rig
    closed(rig)
    n = len(gh.reads)
    lab.handle(event("check_suite", head_sha="9" * 40))
    assert len(gh.reads) == n


def test_windows_close_with_time_and_the_pr_settles(rig):
    lab, gh, store, clock = rig
    closed(rig)
    clock.set("2026-12-26T16:40:00Z")                              # 31 days: revert and hotfix windows closed
    lab.settle(TENANT)
    row = store.mined[ROW]
    assert row["revert_window_closed"] is True and row["hotfix_window_closed"] is True
    assert row["label_bad_observed"] is False                      # still no CI verdict: not observed
    assert not store.states[ROW].settled                           # a revert may still come (days_to_revert)
    clock.set("2027-02-24T16:40:00Z")                              # 91 days: past the lookahead
    lab.settle(TENANT)
    assert store.states[ROW].settled and store.mined[ROW]["observed_through"] == utc("2027-02-24T16:40:00Z")
    clock.set("2027-03-24T16:40:00Z")
    lab.settle(TENANT)
    assert store.mined[ROW]["observed_through"] == utc("2027-02-24T16:40:00Z")   # settled rows are left alone


def test_an_unmerged_close(rig):
    lab, gh, store, clock = rig
    gh.prs[42] = pr42(merged_at=None, merge_commit_sha="d" * 40)   # GitHub's test merge, never used
    gh.timelines[42] = [{"event": "closed", "actor": {"login": "dev-jane"}, "created_at": "2026-11-25T16:40:00Z"}]
    gh.ci_by_sha[pr42()["head"]["sha"]] = ("failure", None)
    lab.handle(event("pr_closed", merged=False, merge_commit_sha=None, merged_at=None))
    row = store.mined[ROW]
    assert row["label_merged"] is False and row["outcome_3class"] == "goes_nowhere"
    assert row["label_abandoned"] is True and row["label_ci_technical"] is True
    assert row["close_reason"] == "ci_technical" and row["close_reason_source"] == "rules"   # never the LLM
    assert row["nowhere_reason"] == "ci_technical"
    assert all(row[c] is None for c in miner.labels.POST_MERGE_COLUMNS) and row["observed_through"] is None
    assert ("ci", pr42()["head"]["sha"], False) in gh.reads        # head CI, every run, as in mine_repo
    assert store.states[ROW].settled and store.states[ROW].merge_commit_sha is None


def test_an_unreadable_timeline_leaves_its_labels_null(rig):
    lab, gh, store, clock = rig
    gh.timelines[42] = None
    closed(rig)
    row = store.mined[ROW]
    assert row["label_merged"] is True and row["label_rework"] is None and row["outcome_3class"] is None


def test_a_reopen_clears_the_outcome(rig):
    lab, gh, store, clock = rig
    closed(rig)
    lab.handle(event("pr_reopened"))
    row = store.mined[ROW]
    assert all(row[c] is None for c in WRITTEN)
    assert store.states[ROW].merged_at is None and store.states[ROW].settled


def test_a_pr_without_a_mined_row_is_written_when_the_row_appears(rig):
    lab, gh, store, clock = rig
    del store.mined[ROW]
    closed(rig)
    assert not store.states[ROW].settled
    store.mined[ROW] = {}                                          # the pr-miner wrote it later
    lab.settle(TENANT)
    assert store.mined[ROW]["label_merged"] is True


def test_columns_match_the_miner_build_labels(monkeypatch):
    """The labeler's post-merge columns are build_labels' for the same findings."""
    from outcome_labeler.store import PrState
    labels = miner.labels
    monkeypatch.setattr(labels, "revert_delay", lambda *a, **k: 3.0)
    monkeypatch.setattr(labels, "hotfix_delay", lambda *a, **k: None)
    monkeypatch.setattr(labels.gitio, "commits_in_range", lambda *a: set())
    monkeypatch.setattr(labels, "ci_fail_labels", lambda api, pr: ("success", None, []))
    st, now = miner.settings(), utc("2026-12-30T00:00:00Z")
    want = labels.build_labels("repo", pr42(), [], None, now, st, obs_cutoff=now)
    s = PrState(TENANT, REPO, 42, merged_at=utc(pr42()["merged_at"]), days_to_revert=3.0, ci_required="success")
    got = columns(s, now, st)
    for c in labels.POST_MERGE_COLUMNS:
        assert got[c] == want[c], c


def test_handler_acks_labelled_and_invalid_messages_and_nacks_failures(rig, validator):
    lab, gh, store, clock = rig
    h = Handler(lab, validator)
    m = Msg(event("pr_closed"))
    assert h(m) == "ok" and m.done == "ack"
    bad = Msg(event("pr_closed", merged="yes"))
    assert h(bad) == "invalid" and bad.done == "ack"
    junk = Msg(b"{")
    assert h(junk) == "invalid" and junk.done == "ack"
    gh.fail = True
    retry = Msg(event("pr_closed"))
    assert h(retry) == "retry" and retry.done == "nack"


def test_intake_fixtures_events_are_valid(validator):
    for kind in ("pr_closed", "pr_reopened", "push", "check_suite"):
        assert not list(validator.iter_errors(event(kind))), kind
    with pytest.raises(AssertionError):
        assert not list(validator.iter_errors({k: v for k, v in event("push").items() if k != "commit_shas"}))


def test_the_app_jwt_is_signed_with_the_key():
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import padding, rsa

    from outcome_labeler.github import AppTokens
    import base64
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                            serialization.NoEncryption()).decode()
    calls = []

    class Resp:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def read(self):
            return json.dumps({"token": "ghs_x", "expires_at": "2099-01-01T00:00:00Z"}).encode()

    def opener(req, timeout):
        calls.append(req)
        return Resp()

    t = AppTokens("123", pem, opener=opener, now=lambda: 1_800_000_000)
    assert t.token("48213") == "ghs_x" and t.token("48213") == "ghs_x" and len(calls) == 1
    assert calls[0].full_url.endswith("/app/installations/48213/access_tokens")
    head, body, sig = calls[0].headers["Authorization"].split(" ")[1].split(".")
    pad = lambda s: base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))  # noqa: E731
    assert json.loads(pad(body))["iss"] == "123"
    key.public_key().verify(pad(sig), f"{head}.{body}".encode(), padding.PKCS1v15(), hashes.SHA256())
