"""The repo's earlier PRs from mined_prs, the rows the history features are built from (same window as training)."""
from __future__ import annotations

import os
import threading
import time

import pandas as pd

QUERY = ('SELECT * FROM mined_prs WHERE "repo" = %s AND "created_at" >= now() - make_interval(days => %s)')
TABLE_ONLY = ("mined_pr_id", "inserted_at")      # the table's own columns, not the miner's


def frame(columns: list[str], rows: list) -> pd.DataFrame:
    """mined_prs rows -> one row per PR, the tenant's own row first when the corpus has the same PR."""
    df = pd.DataFrame(rows, columns=columns)
    if df.empty:
        return df
    df = df.assign(_own=df["tenant_id"].notna()).sort_values("_own", ascending=False, kind="stable")
    df = df.drop_duplicates(subset=["repo", "pr_number"], keep="first")
    return df.drop(columns=["_own", *[c for c in TABLE_ONLY if c in df]]).reset_index(drop=True)


class HistoryStore:
    def __init__(self, store, days: int = 365, cache_seconds: float = 300.0, max_repos: int = 256):
        self.store, self.days = store, days
        self.cache_seconds, self.max_repos = cache_seconds, max_repos
        self._cache: dict[tuple[str, str], tuple[float, pd.DataFrame]] = {}
        self._lock = threading.Lock()

    def rows(self, tenant_id: str, repo: str) -> pd.DataFrame:
        """The repo's earlier rows. Raises when Postgres fails: scoring without history would change the features."""
        key = (tenant_id, repo)
        now = time.monotonic()
        with self._lock:
            hit = self._cache.get(key)
            if hit and now - hit[0] < self.cache_seconds:
                return hit[1]
        df = frame(*self.store.query(tenant_id, QUERY, (repo, self.days)))
        with self._lock:
            if len(self._cache) >= self.max_repos:
                self._cache.pop(min(self._cache, key=lambda k: self._cache[k][0]))
            self._cache[key] = (now, df)
        return df


def from_env(store) -> HistoryStore:
    return HistoryStore(store, days=int(os.environ.get("HISTORY_DAYS", "365")),
                        cache_seconds=float(os.environ.get("HISTORY_CACHE_SECONDS", "300")))
