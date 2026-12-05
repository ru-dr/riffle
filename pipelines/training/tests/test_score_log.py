"""score_log.py: reads the files the score-log writer makes (its own files.py and crypto.py write them here)."""
from __future__ import annotations

import copy
import os
import sys

import pytest

pd = pytest.importorskip("pandas")
pytest.importorskip("pyarrow")
pytest.importorskip("cryptography")

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
sys.path.insert(0, os.path.dirname(HERE))                                   # score_log
sys.path.insert(0, os.path.join(ROOT, "services", "scorelog-writer"))      # the writer's own code
sys.path.insert(0, os.path.join(ROOT, "contracts"))                         # flatten, as the writer imports it

from cryptography.exceptions import InvalidTag  # noqa: E402

import score_log as SL  # noqa: E402
from scorelog_writer import crypto, files, keys  # noqa: E402

TENANT = "48213"
ROW = {
    "delivery_id": "d-0", "tenant_id": TENANT, "repo": "acme-corp/payments", "pr_number": 42,
    "head_sha": "a" * 40, "trigger": "opened", "scored_at": "2026-11-27T12:00:00.000Z",
    "model_version": "riffle-outcome-setup-g/7/new_repos", "miner_version": "7.2.2", "rank_score": 0.61,
    "rank_band": "standard", "layer_weight": 0.0, "unranked_reason": None, "p_lands_clean": 0.4,
    "p_lands_after_rework": 0.35, "p_goes_nowhere": 0.25,
    "features": {"LA": 120.0, "NF": 4.0, "EXP": None, "change_intent": "bugfix", "ah_n": 3.0},
}


def row(**kw):
    r = copy.deepcopy(ROW)
    r.update(kw)
    return r


class FakeKms:
    """Wraps by XOR and checks the tenant, as KMS checks its associated data."""

    kek_name = "projects/p/locations/us-east4/keyRings/riffle-staging/cryptoKeys/tenant-kek"

    def __init__(self):
        self.wraps = 0

    def wrap(self, tenant_id, key):
        self.wraps += 1
        return keys.context(tenant_id) + b"|" + bytes(b ^ 0x5A for b in key)

    def unwrap(self, tenant_id, kek_name, wrapped):
        ctx, _, body = wrapped.partition(b"|")
        if ctx != SL.kms_context(tenant_id):
            raise PermissionError("wrapped for another tenant")
        return bytes(b ^ 0x5A for b in body)


class FakeDb:
    def __init__(self):
        self.statuses = {TENANT: "active", "777": "active"}
        self.keys = {}

    def get(self, tenant_id):
        return self.keys.get(tenant_id)

    def status(self, tenant_id):
        return self.statuses.get(tenant_id)

    def insert(self, tenant_id, wrapped, kek_name):
        self.keys.setdefault(tenant_id, (wrapped, kek_name))


class Log:
    """A local score-log bucket filled by the writer's code."""

    def __init__(self, root):
        self.root, self.db, self.kms = str(root), FakeDb(), FakeKms()
        self.writer_keys = keys.KeyStore(self.db, self.kms)

    def write(self, rows, tenant_id=TENANT, name=None):
        rows = sorted(rows, key=lambda r: r["scored_at"])
        day = rows[0]["scored_at"][:10]
        name = name or files.object_name(tenant_id, day, rows[0]["scored_at"])
        key = self.writer_keys.data_key(tenant_id)
        path = os.path.join(self.root, *name.split("/"))
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as fh:
            fh.write(crypto.encrypt(files.parquet_bytes(rows), key, name))
        return name

    def reader_keys(self):
        return SL.TenantKeys(self.db, self.kms)

    def load(self, tenant_id=TENANT, **kw):
        return SL.load(SL.store(self.root), tenant_id, self.reader_keys(), **kw)


@pytest.fixture
def log(tmp_path):
    return Log(tmp_path / "bucket")


def test_rows_round_trip_from_the_writers_files(log):
    log.write([row(), row(delivery_id="d-1", pr_number=43, scored_at="2026-11-27T12:00:05.000Z")])
    df = log.load()
    assert list(df.columns[:len(SL.META)]) == list(SL.META)
    assert set(df.columns) - set(SL.META) == {"LA", "NF", "EXP", "change_intent", "ah_n"}
    first = df.iloc[0]
    assert first["delivery_id"] == "d-0" and first["pr_number"] == 42 and first["head_sha"] == "a" * 40
    assert first["LA"] == 120.0 and first["change_intent"] == "bugfix" and first["rank_band"] == "standard"
    assert first["scored_at"] == pd.Timestamp("2026-11-27T12:00:00Z")
    assert pd.isna(first["EXP"]) and pd.isna(first["unranked_reason"])     # null stays null


def test_an_unranked_row_has_null_features_not_zeros(log):
    unranked = row(delivery_id="d-u", rank_score=None, rank_band=None, unranked_reason="model_unavailable",
                   model_version=None, p_lands_clean=None, p_lands_after_rework=None, p_goes_nowhere=None,
                   features={})
    log.write([row(), unranked])
    df = log.load().set_index("delivery_id")
    u = df.loc["d-u"]
    assert u["unranked_reason"] == "model_unavailable"
    assert all(pd.isna(u[c]) for c in ("LA", "NF", "change_intent", "rank_score", "model_version"))
    assert df.loc["d-0", "LA"] == 120.0


def test_only_unranked_rows_give_no_feature_columns(log):
    log.write([row(features={}, rank_score=None, rank_band=None, unranked_reason="plan_limit")])
    df = log.load()
    assert list(df.columns) == list(SL.META) and len(df) == 1


def test_a_column_the_writer_stored_as_json_text_is_decoded(log):
    a = row(features={"x": 1.5, "flag": True})
    b = row(delivery_id="d-1", features={"x": "high", "flag": 2.0})
    log.write([a, b])
    df = log.load().set_index("delivery_id")
    assert df.loc["d-0", "x"] == 1.5 and df.loc["d-1", "x"] == "high"
    assert df.loc["d-0", "flag"] is True and df.loc["d-1", "flag"] == 2.0


def test_plain_string_features_are_left_alone(log):
    log.write([row(features={"lang": "go"}), row(delivery_id="d-1", features={"lang": "null"})])
    df = log.load().set_index("delivery_id")
    assert df.loc["d-1", "lang"] == "null" and df.loc["d-0", "lang"] == "go"


def test_a_feature_named_like_a_top_level_column_is_renamed(log):
    log.write([row(features={"repo": 1.0, "LA": 2.0})])
    df = log.load()
    assert df["repo"].iloc[0] == "acme-corp/payments" and df["features/repo"].iloc[0] == 1.0


def test_a_message_written_twice_is_one_row(log):
    log.write([row()])
    log.write([row(), row(delivery_id="d-1", scored_at="2026-11-27T13:00:00.000Z")])
    df = log.load()
    assert sorted(df["delivery_id"]) == ["d-0", "d-1"]


def test_dates_are_inclusive_and_as_of_cuts_later_rows_and_files(log, monkeypatch):
    log.write([row(delivery_id="a", scored_at="2026-11-26T23:59:59.000Z")])
    log.write([row(delivery_id="b", scored_at="2026-11-27T08:00:00.000Z"),
               row(delivery_id="c", scored_at="2026-11-27T18:00:00.000Z")])
    log.write([row(delivery_id="d", scored_at="2026-11-28T01:00:00.000Z")])
    assert sorted(log.load(start="2026-11-27", end="2026-11-28")["delivery_id"]) == ["b", "c", "d"]
    assert sorted(log.load(end="2026-11-26")["delivery_id"]) == ["a"]

    read = []
    real = SL.LocalStore.read
    monkeypatch.setattr(SL.LocalStore, "read", lambda self, n: read.append(n) or real(self, n))
    df = log.load(as_of="2026-11-27T12:00:00Z")
    assert sorted(df["delivery_id"]) == ["a", "b"]                         # c scored later, d's day is later
    assert not any("date=2026-11-28" in n for n in read)


def test_triggers_and_miner_version_filter(log):
    log.write([row(), row(delivery_id="d-1", trigger="synchronize"),
               row(delivery_id="d-2", miner_version="7.1.0")])
    assert sorted(log.load(triggers=("opened",))["delivery_id"]) == ["d-0", "d-2"]
    assert sorted(log.load(miner_version="7.2.2")["delivery_id"]) == ["d-0", "d-1"]


def test_tenants_are_separate(log):
    log.write([row()])
    log.write([row(tenant_id="777", delivery_id="other")], tenant_id="777")
    assert list(log.load()["delivery_id"]) == ["d-0"]
    assert list(log.load(tenant_id="777")["delivery_id"]) == ["other"]


def test_a_file_moved_to_another_tenant_does_not_open(log):
    name = log.write([row()])
    log.write([row(tenant_id="777", delivery_id="x")], tenant_id="777")
    moved = name.replace(f"tenant={TENANT}", "tenant=777")
    src = os.path.join(log.root, *name.split("/"))
    dst = os.path.join(log.root, *moved.split("/"))
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    os.replace(src, dst)
    with pytest.raises(InvalidTag):
        log.load(tenant_id="777")


def test_reading_never_makes_a_key(log, tmp_path):
    log.write([row()])
    wraps, stored = log.kms.wraps, dict(log.db.keys)
    os.makedirs(os.path.join(log.root, "score_log", "tenant=777", "date=2026-11-27"))
    open(os.path.join(log.root, "score_log", "tenant=777", "date=2026-11-27", "120000-x.parquet.enc"), "wb").close()
    with pytest.raises(LookupError):
        log.load(tenant_id="777")
    assert log.kms.wraps == wraps and log.db.keys == stored
    empty = log.load(tenant_id="999")                    # no files: no key needed
    assert empty.empty and list(empty.columns) == list(SL.META)


def test_a_bad_tenant_id_is_refused(log):
    with pytest.raises(ValueError):
        log.load(tenant_id="../48213")


def test_the_kms_context_is_the_writers():
    assert SL.kms_context(TENANT) == keys.context(TENANT)

    class Client:
        def decrypt(self, request):
            assert request["additional_authenticated_data"] == keys.context(TENANT)
            return type("R", (), {"plaintext": b"k" * 32})()

    assert SL.KmsUnwrapper(Client()).unwrap(TENANT, "kek", b"w") == b"k" * 32


def test_a_bucket_is_read_like_a_directory(log):
    name = log.write([row()])

    class Blob:
        def __init__(self, n):
            self.name = n

        def download_as_bytes(self):
            with open(os.path.join(log.root, *self.name.split("/")), "rb") as fh:
                return fh.read()

    class Bucket:
        def list_blobs(self, prefix):
            return [Blob(name), Blob(f"score_log/tenant={TENANT}/date=2026-11-27/notes.txt")]

        def blob(self, n):
            return Blob(n)

    df = SL.load(SL.GcsStore(Bucket()), TENANT, log.reader_keys())
    assert list(df["delivery_id"]) == ["d-0"]


# ---- joining onto training frames ----------------------------------------

def _scores(log):
    log.write([
        row(delivery_id="o", trigger="opened", scored_at="2026-11-27T10:00:00.000Z", features={"LA": 10.0}),
        row(delivery_id="l", trigger="labeled", scored_at="2026-11-27T15:00:00.000Z", features={"LA": 10.0, "ci": 1.0}),
        row(delivery_id="s", trigger="synchronize", head_sha="b" * 40, scored_at="2026-11-27T16:00:00.000Z",
            features={"LA": 30.0}),
    ])
    return log.load()


def test_join_takes_the_first_score_of_each_head(log):
    scores = _scores(log)
    dataset = pd.DataFrame({"repo": ["acme-corp/payments", "acme-corp/payments", "o/other"],
                            "pr_number": [42, 42, 1], "head_sha": ["a" * 40, "b" * 40, "c" * 40],
                            "LA": [99, 98, 97]}, index=[5, 6, 7])
    out = SL.join(dataset, scores)
    assert list(out.index) == [5, 6, 7] and list(out["LA"]) == [99, 98, 97]     # the miner's columns untouched
    assert list(out["scored_delivery_id"].iloc[:2]) == ["o", "s"]              # not the later rescore "l"
    assert pd.isna(out["scored_ci"].iloc[0]) and pd.isna(out["scored_delivery_id"].iloc[2])


def test_join_with_a_time_never_uses_a_later_score(log):
    scores = _scores(log)
    snaps = pd.DataFrame({"repo": ["acme-corp/payments"] * 4, "pr_number": [42] * 4,
                          "snapshot_head_sha": ["a" * 40, "a" * 40, "a" * 40, "b" * 40],
                          "snapshot_at": ["2026-11-27T09:00:00Z", "2026-11-27T12:00:00Z", None,
                                          "2026-11-28T00:00:00Z"]})
    out = SL.join(snaps, scores, head_col="snapshot_head_sha", time_col="snapshot_at")
    assert pd.isna(out["scored_delivery_id"].iloc[0])                          # before any score
    assert out["scored_delivery_id"].iloc[1] == "o"                            # "l" came after 12:00
    assert pd.isna(out["scored_delivery_id"].iloc[2])                          # no time: no score
    assert out["scored_delivery_id"].iloc[3] == "s" and out["scored_LA"].iloc[3] == 30.0
    assert list(out["snapshot_at"].iloc[[0, 1, 3]]) == list(snaps["snapshot_at"].iloc[[0, 1, 3]])


def test_join_on_the_pr_alone(log):
    scores = _scores(log)
    at_open = scores[scores["trigger"] == "opened"]
    out = SL.join(pd.DataFrame({"repo": ["acme-corp/payments"], "pr_number": [42], "head_sha": ["z" * 40]}),
                  at_open, head_col=None)
    assert out["scored_delivery_id"].iloc[0] == "o" and out["scored_head_sha"].iloc[0] == "a" * 40
