"""The backfill hands the repo's history (rows WITH sidecars) to the pr-miner through the bucket (pr_miner/history.py,
ADR 0044): the real batch miner on a local 'GitHub', a fake GCS client, no network."""
import json
import logging
import os
from datetime import datetime, timedelta, timezone

import pytest

from conftest import FakeApp, FakePublisher, event, pr_object
from pr_miner import backfill as bf
from pr_miner import history, mining
from pr_miner.workspace import Workspace
from test_backfill import FakeStore, NoRefresh, req
from test_backfill import FakeApp as BackfillApp

KEY = "pr-miner-history/48213/acme__payments/history.partial.jsonl"


# ---------------------------------------------------------------- a fake google.cloud.storage.Client

class FakeBlob:
    def __init__(self, bucket, key):
        self.bucket, self.key = bucket, key
        self.data, self.updated = None, None

    def upload_from_filename(self, path, content_type=None):
        with open(path, "rb") as fh:
            self.data = fh.read()
        self.bucket.clock[0] += timedelta(seconds=1)
        self.updated = self.bucket.clock[0]
        self.bucket.objects[self.key] = self

    def download_to_filename(self, path):
        self.bucket.downloads += 1
        if self.bucket.fail_download:
            raise OSError("gcs down")
        with open(path, "wb") as fh:
            fh.write(self.data)


class FakeBucket:
    def __init__(self):
        self.objects, self.downloads = {}, 0
        self.fail_get = self.fail_download = False
        self.clock = [datetime(2030, 1, 1, tzinfo=timezone.utc)]     # objects newer than any local file in a test

    def blob(self, key):
        return self.objects.get(key) or FakeBlob(self, key)

    def get_blob(self, key):
        if self.fail_get:
            raise ConnectionError("gcs unreachable")
        return self.objects.get(key)


class FakeGCS:
    def __init__(self):
        self.buckets = {}

    def bucket(self, name):
        return self.buckets.setdefault(name, FakeBucket())


# ---------------------------------------------------------------- helpers

def _settings():
    import config
    st = config.Settings()
    st.enable_github_api = False          # no GitHub: PRs are found from the clone's commit messages
    st.github_token, st.github_tokens = None, ()
    st.pr_discovery = "git"
    st.workers = 1
    return st


def _backfill(tmp_path, origin, store, gcs, monkeypatch):
    monkeypatch.setattr(bf, "HeaderRefresher", NoRefresh)
    import mine_repo
    ws = Workspace(str(tmp_path / "backfill-cache"), remote_url=lambda repo: origin["bare"])
    return bf.Backfill(store, BackfillApp(), ws, FakePublisher(), mining.Contracts(), mine_repo.mine_repo, _settings,
                       now=lambda: datetime(2025, 2, 1, tzinfo=timezone.utc),
                       history_store=history.HistoryStore("snapshots", client=gcs) if gcs else None)


def _miner(tmp_path, origin, gcs=None, name="live-cache"):
    import library
    ws = Workspace(str(tmp_path / name), remote_url=lambda repo: origin["bare"])
    return mining.Miner(app=FakeApp(pr_object(origin)), workspace=ws, publisher=FakePublisher(),
                        contracts=mining.Contracts(), library=library, settings_factory=_settings,
                        now=lambda: "2025-01-12T00:01:00Z",
                        history_store=history.HistoryStore("snapshots", client=gcs) if gcs else None)


def _live_row(m, origin, delivery="72d3162e-cc78-11e3-81ab-4c9367dc0958"):
    assert m.handle(json.dumps(event(origin, delivery=delivery)).encode()) == "published"
    return m.publisher.sent[-1][0]["row"]


def _repo_wide():
    from features import merge_signals, repo_local
    return (*merge_signals.COLUMNS, *repo_local.COLUMNS)


# ---------------------------------------------------------------- tests

def test_the_names_are_the_miners():
    import mine_repo
    from features import merge_signals, repo_local
    assert set(history.SIDECARS) == {merge_signals.SIDECAR, repo_local.SIDECAR}
    assert history.FILE == mining.HISTORY_FILE
    assert mine_repo.CKPT_STAMP not in history.SIDECARS
    assert history.object_key("48213", "acme/payments") == KEY


def test_backfill_uploads_its_rows_with_their_sidecars(tmp_path, origin, monkeypatch):
    gcs, store = FakeGCS(), FakeStore([req()])
    j = _backfill(tmp_path, origin, store, gcs, monkeypatch)
    assert j.run()["done"] == 1
    assert sorted(r["pr_number"] for _, r in store.rows) == [1, 2]       # mined_prs gets the rows WITHOUT sidecars
    assert not any(k in r for _, r in store.rows for k in history.SIDECARS)

    obj = gcs.bucket("snapshots").objects[KEY]
    rows = [json.loads(line) for line in obj.data.decode().splitlines()]
    assert sorted(r["pr_number"] for r in rows) == [1, 2]
    for r in rows:
        assert r["repo"] == "acme/payments"
        assert all(r.get(k) for k in history.SIDECARS)                  # what the live repo-wide columns need
        assert "_ckpt" not in r
        assert r["merged_at"] is not None                               # the finished row, labels included
    state = j.ws.state_dir("48213", "acme/payments")
    assert not os.path.exists(os.path.join(state, "backfill.partial.jsonl"))   # the checkpoint is dropped


def test_without_a_bucket_nothing_is_uploaded_and_the_checkpoint_is_dropped(tmp_path, origin, monkeypatch):
    store = FakeStore([req()])
    j = _backfill(tmp_path, origin, store, None, monkeypatch)
    assert j.run()["done"] == 1 and len(store.rows) == 2
    assert not os.path.exists(os.path.join(j.ws.state_dir("48213", "acme/payments"), "backfill.partial.jsonl"))


def test_an_upload_failure_still_finishes_the_request(tmp_path, origin, monkeypatch, caplog):
    class Broken:
        def upload(self, *a):
            raise ConnectionError("gcs down")
    store = FakeStore([req()])
    j = _backfill(tmp_path, origin, store, None, monkeypatch)
    j.history_store = Broken()
    with caplog.at_level(logging.ERROR, logger="pr_miner.backfill"):
        assert j.run()["done"] == 1
    assert store.log[0][:3] == ("done", "acme/payments", 2)
    assert "history upload failed" in caplog.text


def test_a_live_row_gets_repo_wide_columns_from_the_backfills_history(tmp_path, origin, monkeypatch):
    without = _live_row(_miner(tmp_path, origin, name="no-history"), origin)
    assert all(without[c] is None for c in _repo_wide())                 # today: unknown, never zero

    gcs = FakeGCS()
    _backfill(tmp_path, origin, FakeStore([req()]), gcs, monkeypatch).run()
    m = _miner(tmp_path, origin, gcs)
    row = _live_row(m, origin)
    assert os.path.isfile(os.path.join(m.ws.state_dir("48213", "acme/payments"), mining.HISTORY_FILE))
    # PRs #1 and #2 closed before PR #7 opened: counted, so these are measured, not null
    assert row["repo_outside_closed_count"] == 0                         # neither author is an outsider
    assert row["repo_agent_pr_load_30d"] == 0
    assert row["max_sim_open_prs"] == 0.0
    assert row["max_sim_recent_merged"] is not None
    assert row["similar_pr_count"] is not None
    assert m.contracts.problems(m.publisher.sent[-1][0]) == []

    # the next PR reuses the file: the bucket is asked again only after history_check_s
    bucket = gcs.bucket("snapshots")
    _live_row(m, origin, delivery="d2")
    assert bucket.downloads == 1


def test_a_newer_object_replaces_the_local_file_an_older_one_does_not(tmp_path):
    gcs = FakeGCS()
    hs = history.HistoryStore("snapshots", client=gcs)
    src, dest = tmp_path / "src.jsonl", tmp_path / "dest.jsonl"
    assert hs.download_if_newer("48213", "acme/payments", str(dest)) is False   # no object yet
    src.write_text('{"pr_number": 1}\n')
    hs.upload("48213", "acme/payments", str(src))
    assert hs.download_if_newer("48213", "acme/payments", str(dest)) is True
    assert dest.read_text() == '{"pr_number": 1}\n'
    assert hs.download_if_newer("48213", "acme/payments", str(dest)) is False   # same age: kept
    src.write_text('{"pr_number": 2}\n')
    hs.upload("48213", "acme/payments", str(src))                              # a later backfill
    assert hs.download_if_newer("48213", "acme/payments", str(dest)) is True
    assert dest.read_text() == '{"pr_number": 2}\n'


@pytest.mark.parametrize("failure", ["get", "download"])
def test_a_download_failure_leaves_the_columns_null_and_is_logged(tmp_path, origin, caplog, failure):
    gcs = FakeGCS()
    bucket = gcs.bucket("snapshots")
    src = tmp_path / "h.jsonl"
    src.write_text("")
    history.HistoryStore("snapshots", client=gcs).upload("48213", "acme/payments", str(src))
    bucket.fail_get, bucket.fail_download = failure == "get", failure == "download"
    m = _miner(tmp_path, origin, gcs)
    with caplog.at_level(logging.WARNING, logger="pr_miner"):
        row = _live_row(m, origin)                                       # fail open: still mined and published
    assert all(row[c] is None for c in _repo_wide())
    assert "history download failed" in caplog.text
    assert not os.path.exists(os.path.join(m.ws.state_dir("48213", "acme/payments"), mining.HISTORY_FILE))
    assert not [f for f in os.listdir(m.ws.state_dir("48213", "acme/payments")) if f.endswith(".download")]


def _sc(num, opened, closed, merged, tokens):
    return {"repo": "acme/payments", "pr_number": num, "__merge_signals__": {
        "number": num, "opened": opened, "closed": closed, "merged": merged, "outsider": True, "agent": None,
        "first_response": None, "tokens": tokens}}


def test_history_after_the_live_prs_open_is_not_used(tmp_path, origin):
    """Point-in-time: PR #7 opened 2025-01-12. Five outsider PRs closed before it (three merged); three closed after
    it, unmerged, with the live PR's own words. Only the first five may count."""
    before = [_sc(100 + i, f"2024-12-0{i + 1}T00:00:00Z", f"2024-12-1{i}T00:00:00Z", i < 3, ["zzz"])
              for i in range(5)]
    words = ["change", "a", "adds", "new", "new()", "adds new()"]
    after = [_sc(200 + i, "2025-01-15T00:00:00Z", "2025-01-20T00:00:00Z", False, words) for i in range(3)]
    after.append(_sc(300, "2025-01-15T00:00:00Z", "2025-01-20T00:00:00Z", True, words))      # merged later

    def live(rows, cache):
        m = _miner(tmp_path, origin, name=cache)
        with open(os.path.join(m.ws.state_dir("48213", "acme/payments"), mining.HISTORY_FILE), "w") as fh:
            for r in rows:
                fh.write(json.dumps(r) + "\n")
        return _live_row(m, origin)

    row = live(before + after, "pit")
    assert row["repo_outside_closed_count"] == 5
    assert row["repo_outside_merge_rate"] == 0.6                         # 3 of the 5 before; the later ones unseen
    assert row["max_sim_recent_merged"] == 0.0                           # #300 merged after: not a neighbour
    assert row["max_sim_open_prs"] == 0.0                                # opened after: not open at t either

    # control: the same PRs moved before the open DO count, so the test above can see a leak
    moved = [{**r, "__merge_signals__": {**r["__merge_signals__"], "opened": "2025-01-01T00:00:00Z",
                                          "closed": "2025-01-05T00:00:00Z"}} for r in after]
    control = live(before + moved, "control")
    assert control["repo_outside_closed_count"] == 9
    assert control["max_sim_recent_merged"] > 0.0
