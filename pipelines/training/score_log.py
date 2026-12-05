"""
score_log.py — ADR 0024's loader: a tenant's score log as a frame of the features the scorer saw.

The score-log writer (services/scorelog-writer, ADR 0024 and ADR 0028) stores one row per score as

    score_log/tenant=<tenant_id>/date=<YYYY-MM-DD>/<HHMMSS>-<random>.parquet.enc

in the score-log bucket. Each file is  RFLE1 | 12-byte nonce | AES-256-GCM(Parquet)  under the tenant's data
key, with the object's name as associated data. The data key is in Postgres (tenant_keys), wrapped by the KMS
key tenant-kek with "riffle-tenant-data-key:<tenant_id>" as associated data. Columns are the message's JSON
Pointers (ADR 0012): /delivery_id, /rank_score, /features/LA, ...

    import score_log as SL
    keys = SL.TenantKeys(SL.PostgresKeys(conninfo), SL.KmsUnwrapper())
    log = SL.load(SL.store("gs://<score-log bucket>"), "48213", keys, start="2026-11-01", end="2026-11-30",
                  as_of="2026-12-01T00:00:00Z", triggers=("opened",))
    f = SL.join(training_frame, log, head_col="head_sha")        # adds scored_* columns

Rules it enforces:
  - Reading never makes a key. A tenant without one (deleted, or never scored) raises LookupError.
  - One row per delivery_id: the writer can store a message delivered twice in two files. The earliest
    scored_at is kept.
  - Point-in-time: as_of drops every row scored after it (and skips files dated after it); join() matches a
    training row only with scores made at or before its own time (time_col), or, without one, with the first
    score of that head commit, never a later rescore.
  - Nulls stay null: an unranked row's empty features object becomes null features, never zeros.
  - The miner version each row records is kept (miner_version=... filters on it): a logged row is used only
    with the extractor version it records (ADR 0024).

Feature columns keep their names (LA, ah_n, ...). A feature whose name is also a top-level column is
renamed features/<name>.

Known limit: the writer stores a feature column whose values mix types within one file (a number and a string)
as JSON text. Such a column is decoded back when every value parses as JSON and the parsed values are of more
than one kind; a column of plain strings that all happen to be JSON of different kinds would be decoded too.
"""
from __future__ import annotations

import io
import json
import os
import re
from datetime import date, datetime, timezone

import pandas as pd

PREFIX = "score_log"
SUFFIX = ".parquet.enc"
MAGIC = b"RFLE1"           # services/scorelog-writer/scorelog_writer/crypto.py
NONCE = 12
KEY_BYTES = 32
TENANT_ID = re.compile(r"^[1-9][0-9]{0,19}$")      # contracts/score_log.schema.json
_DATE = re.compile(r"/date=(\d{4}-\d{2}-\d{2})/")

# Top-level columns of contracts/score_log.schema.json, in this order in the frame; features follow.
META = ("delivery_id", "tenant_id", "repo", "pr_number", "head_sha", "trigger", "scored_at", "model_version",
        "miner_version", "rank_score", "rank_band", "layer_weight", "unranked_reason", "p_lands_clean",
        "p_lands_after_rework", "p_goes_nowhere")
KEY = ("repo", "pr_number", "head_sha")


# ---- where the files are --------------------------------------------------

class LocalStore:
    """A directory holding score_log/... as the bucket does (a copy, or a test)."""

    def __init__(self, root: str):
        self.root = os.path.abspath(root)

    def list(self, prefix: str) -> list[str]:
        top = os.path.join(self.root, os.path.dirname(prefix))
        out = []
        for d, _, names in os.walk(top):
            for n in names:
                rel = os.path.relpath(os.path.join(d, n), self.root).replace(os.sep, "/")
                if rel.startswith(prefix):
                    out.append(rel)
        return sorted(out)

    def read(self, name: str) -> bytes:
        with open(os.path.join(self.root, *name.split("/")), "rb") as fh:
            return fh.read()


class GcsStore:
    """The score-log bucket. Pass a google.cloud.storage Bucket, or a name (a client is made on first use)."""

    def __init__(self, bucket):
        self._bucket = bucket

    def bucket(self):
        if isinstance(self._bucket, str):
            from google.cloud import storage
            self._bucket = storage.Client().bucket(self._bucket)
        return self._bucket

    def list(self, prefix: str) -> list[str]:
        return sorted(b.name for b in self.bucket().list_blobs(prefix=prefix))

    def read(self, name: str) -> bytes:
        return self.bucket().blob(name).download_as_bytes()


def store(location: str):
    """gs://<bucket> for the bucket, anything else for a local directory."""
    if location.startswith("gs://"):
        return GcsStore(location.removeprefix("gs://").strip("/"))
    return LocalStore(location)


# ---- the tenant's data key ------------------------------------------------

def kms_context(tenant_id: str) -> bytes:
    """KMS associated data, as the writer wraps it (scorelog_writer/keys.py)."""
    return f"riffle-tenant-data-key:{tenant_id}".encode()


class KmsUnwrapper:
    """Unwraps a data key with tenant-kek. Pass a KeyManagementServiceClient (or a fake); else one is made."""

    def __init__(self, client=None):
        self._client = client

    def client(self):
        if self._client is None:
            from google.cloud import kms
            self._client = kms.KeyManagementServiceClient()
        return self._client

    def unwrap(self, tenant_id: str, kek_name: str, wrapped: bytes) -> bytes:
        return self.client().decrypt(request={"name": kek_name, "ciphertext": wrapped,
                                              "additional_authenticated_data": kms_context(tenant_id)}).plaintext


class PostgresKeys:
    """Reads tenant_keys under row-level security (app.tenant_id for the transaction). Read only."""

    def __init__(self, conninfo: str):
        self.conninfo = conninfo

    def get(self, tenant_id: str):
        """(wrapped_key, kek_name) or None."""
        import psycopg
        with psycopg.connect(self.conninfo, autocommit=False, connect_timeout=10) as c, c.transaction():
            c.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant_id,))
            row = c.execute("SELECT wrapped_key, kek_name FROM tenant_keys WHERE tenant_id = %s",
                            (tenant_id,)).fetchone()
        return (bytes(row[0]), row[1]) if row else None


class TenantKeys:
    """data_key(tenant_id): the plain key, unwrapped in memory. db has get(tenant_id) -> (wrapped, kek_name) or
    None; kms has unwrap(tenant_id, kek_name, wrapped). The writer's keys.Db and keys.Kms fit both."""

    def __init__(self, db, kms):
        self.db, self.kms = db, kms
        self._cache: dict[str, bytes] = {}

    def data_key(self, tenant_id: str) -> bytes:
        if tenant_id not in self._cache:
            stored = self.db.get(tenant_id)
            if stored is None:
                raise LookupError(f"tenant {tenant_id} has no data key (deleted, or never scored)")
            key = self.kms.unwrap(tenant_id, stored[1], stored[0])
            if len(key) != KEY_BYTES:
                raise ValueError(f"tenant {tenant_id}: data key is {len(key)} bytes, not {KEY_BYTES}")
            self._cache[tenant_id] = key
        return self._cache[tenant_id]


def decrypt(blob: bytes, key: bytes, object_name: str) -> bytes:
    """Raises ValueError for a file in another format, and cryptography's InvalidTag for a wrong key, a changed
    file or a file read under another name."""
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    if not blob.startswith(MAGIC):
        raise ValueError(f"{object_name}: not a Riffle encrypted file")
    nonce = blob[len(MAGIC):len(MAGIC) + NONCE]
    return AESGCM(key).decrypt(nonce, blob[len(MAGIC) + NONCE:], object_name.encode())


# ---- files to a frame -----------------------------------------------------

def _day(d) -> str | None:
    if d is None:
        return None
    if isinstance(d, (date, datetime)):
        return _utc(d).date().isoformat() if isinstance(d, datetime) else d.isoformat()
    return str(d)[:10]


def _utc(t) -> pd.Timestamp:
    ts = pd.Timestamp(t)
    return ts.tz_localize("UTC") if ts.tzinfo is None else ts.tz_convert("UTC")


def list_files(st, tenant_id: str, start=None, end=None) -> list[str]:
    """The tenant's files dated start..end (both inclusive, YYYY-MM-DD in UTC; None = open), oldest day first."""
    if not TENANT_ID.match(str(tenant_id)):
        raise ValueError(f"not a tenant id: {tenant_id!r}")
    lo, hi = _day(start), _day(end)
    out = []
    for name in st.list(f"{PREFIX}/tenant={tenant_id}/date="):
        m = _DATE.search(name)
        if not name.endswith(SUFFIX) or not m:
            continue
        if (lo is None or m.group(1) >= lo) and (hi is None or m.group(1) <= hi):
            out.append(name)
    return sorted(out, key=lambda n: (_DATE.search(n).group(1), n))


def _unescape(segment: str) -> str:
    return segment.replace("~1", "/").replace("~0", "~")


def _kind(v) -> str:
    return "bool" if isinstance(v, bool) else "number" if isinstance(v, (int, float)) else type(v).__name__


def _decode_mixed(s: pd.Series) -> pd.Series:
    """A column the writer stored as JSON text because its values mixed types; anything else unchanged."""
    if not (s.dtype == object or pd.api.types.is_string_dtype(s)):     # pandas 3 reads text as "str"
        return s
    values = s.dropna()
    if values.empty or not all(isinstance(v, str) for v in values):
        return s
    try:
        parsed = [json.loads(v) for v in values]
    except ValueError:
        return s
    kinds = {_kind(v) for v in parsed}
    if not kinds <= {"bool", "number", "str"} or len(kinds) < 2:
        return s
    out = pd.Series([None] * len(s), index=s.index, dtype=object)
    out[values.index] = parsed
    return out


def frame_from_parquet(data: bytes) -> pd.DataFrame:
    """One decrypted file to a frame: top-level columns by name, then one column per feature."""
    import pyarrow.parquet as pq
    raw = pq.read_table(io.BytesIO(data)).to_pandas()
    cols = {}
    for c in raw.columns:
        if c == "/features":                    # an empty features object (an unranked row): no features
            bad = raw[c].dropna()
            bad = bad[bad != "{}"]
            if not bad.empty:
                raise ValueError(f"/features holds {bad.iloc[0]!r}, expected an empty object")
            continue
        if c.startswith("/features/"):
            name = _unescape(c[len("/features/"):])
            cols[f"features/{name}" if name in META else name] = _decode_mixed(raw[c])
        elif c.startswith("/") and c.count("/") == 1:
            cols[_unescape(c[1:])] = raw[c]
        else:
            raise ValueError(f"unexpected score log column {c!r}")
    df = pd.DataFrame(cols, index=raw.index)
    for c in META:
        if c not in df.columns:
            df[c] = None
    return df


def read_file(st, name: str, key: bytes) -> pd.DataFrame:
    return frame_from_parquet(decrypt(st.read(name), key, name))


def load(st, tenant_id: str, keys, start=None, end=None, as_of=None, triggers=None,
         miner_version=None) -> pd.DataFrame:
    """A tenant's score log rows, one per delivery_id, sorted by scored_at.

    st            a store (store("gs://...") or a directory)
    keys          anything with data_key(tenant_id) -> bytes (TenantKeys)
    start, end    file dates, inclusive (UTC days)
    as_of         drop every row scored after this time (point-in-time cut)
    triggers      keep only these PR event actions, e.g. ("opened",) for layer fits (ADR 0024)
    miner_version keep only rows made by this extractor version (a string, or a collection of them)
    """
    tenant_id = str(tenant_id)
    cut = _utc(as_of) if as_of is not None else None
    hi = _day(end)
    if cut is not None and (hi is None or cut.date().isoformat() < hi):
        hi = cut.date().isoformat()
    names = list_files(st, tenant_id, start, hi)
    frames = []
    if names:
        key = keys.data_key(tenant_id)
        frames = [read_file(st, n, key) for n in names]
    frames = [f for f in frames if not f.empty]
    if not frames:
        out = pd.DataFrame({c: pd.Series(dtype=object) for c in META})
        out["scored_at"] = pd.Series(dtype="datetime64[ns, UTC]")
        return out
    df = pd.concat(frames, ignore_index=True, sort=False)
    wrong = df[df["tenant_id"].astype(str) != tenant_id]
    if not wrong.empty:
        raise ValueError(f"tenant {tenant_id}'s files hold rows of tenant {wrong['tenant_id'].iloc[0]}")
    df["scored_at"] = pd.to_datetime(df["scored_at"], utc=True, format="ISO8601")
    if cut is not None:
        df = df[df["scored_at"] <= cut]
    if triggers is not None:
        df = df[df["trigger"].isin(list(triggers))]
    if miner_version is not None:
        wanted = [miner_version] if isinstance(miner_version, str) else list(miner_version)
        df = df[df["miner_version"].isin(wanted)]
    df = df.sort_values(["scored_at", "delivery_id"], kind="stable").drop_duplicates("delivery_id", keep="first")
    features = sorted(c for c in df.columns if c not in META)
    return df[list(META) + features].reset_index(drop=True)


def join(frame: pd.DataFrame, log: pd.DataFrame, head_col: str | None = "head_sha", time_col: str | None = None,
         prefix: str = "scored_") -> pd.DataFrame:
    """frame (a frames.py training frame) with the log's columns added as <prefix><name>, matched on repo,
    pr_number and frame[head_col] (None: repo and pr_number only). Rows and their order are kept; a row with no
    score gets nulls.

    With time_col, a row gets the latest score made at or before frame[time_col] (a row without a time gets
    none). Without it, a row gets the first score of its key: later rescores of the same head never stand in.
    """
    on = ["repo", "pr_number"] + ([head_col] if head_col else [])
    log_on = ["repo", "pr_number"] + (["head_sha"] if head_col else [])
    right = log.rename(columns={c: f"{prefix}{c}" for c in log.columns if c not in log_on})
    right = right.rename(columns=dict(zip(log_on, on)))
    when = f"{prefix}scored_at"
    left = frame.reset_index(drop=True).copy()
    left["__row"] = range(len(left))
    if time_col is None:
        first = right.sort_values(when, kind="stable").drop_duplicates(on, keep="first")
        out = left.merge(first, on=on, how="left")
    else:
        t = pd.to_datetime(left[time_col], utc=True, format="ISO8601")
        has = left[t.notna()].assign(__t=t[t.notna()]).sort_values("__t", kind="stable")
        r = right.dropna(subset=[when]).sort_values(when, kind="stable")
        for c in on:
            if c in r.columns and c in has.columns and r[c].dtype != has[c].dtype:
                r[c] = r[c].astype(has[c].dtype)
        matched = pd.merge_asof(has, r, left_on="__t", right_on=when, by=on, direction="backward")
        out = pd.concat([matched.drop(columns="__t"), left[t.isna()]], ignore_index=True, sort=False)
    out = out.sort_values("__row", kind="stable").drop(columns="__row").reset_index(drop=True)
    out.index = frame.index
    return out
