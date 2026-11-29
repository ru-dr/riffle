"""The repo's earlier PRs, which the 23 history features are built from: rows of mined_prs (ADR 0029).

mined_prs is the table the trainer (services/trainer) trains on, so the scorer builds history from the same rows
the model learned from, over the same window: the repo's PRs created in the last HISTORY_DAYS days (the trainer's
RIFFLE_HISTORY_DAYS, 365). Row-level security gives the tenant's own rows and the public corpus (tenant_id null);
when a PR is in both, the tenant's row wins. A repo with no rows yet has no history: every history feature is then
what it is for a repo's first PR, as in training. build_features keeps point-in-time: only PRs that closed before
this PR opened count. Results are cached per repo for CACHE_SECONDS.

The rows are written by the pr-miner, the install backfill and the outcome labeller (none built yet).
"""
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
        """The repo's earlier rows (empty when there are none). Raises when Postgres cannot be read: scoring without
        the history the repo has would give different features, so the message is retried instead."""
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
