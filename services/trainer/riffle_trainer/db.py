"""Training rows from Postgres: the latest N PRs plus older context rows that only build author/repo history."""
from __future__ import annotations

import logging
import os
import time
from dataclasses import dataclass, field

import pandas as pd

import outcome_features as OF

log = logging.getLogger("riffle.trainer.db")
IDENT = str.maketrans({c: None for c in '"\'; \t\r\n\\'})      # a table name is an identifier, never a value


def _env(name, default=None):
    v = os.environ.get(name)
    return v if v not in (None, "") else default


def table_name(raw: str) -> str:
    """schema.table, with anything that is not part of an identifier removed."""
    parts = [p.translate(IDENT) for p in str(raw).split(".") if p.translate(IDENT)]
    if not parts or len(parts) > 2:
        raise ValueError(f"not a table name: {raw!r}")
    return ".".join(f'"{p}"' for p in parts)


def restore_case(frame: pd.DataFrame) -> tuple[pd.DataFrame, list]:
    """Put back mixed-case column names (LA, EXP ...) that Postgres folded to lower case in an unquoted table."""
    want = {c.lower(): c for c in OF.FEATURES + ("repo", "pr_number", "created_at", "closed_at", "head_sha")
            if c != c.lower()}
    renamed = {c: want[c.lower()] for c in frame.columns if c.lower() in want and c not in want.values()}
    return (frame.rename(columns=renamed), sorted(renamed.values())) if renamed else (frame, [])


@dataclass
class Fetched:
    """What a job read: the rows, and which of them it may train on."""
    rows: pd.DataFrame
    train_prs: int
    context_prs: int
    repos: int
    newest: str | None = None
    renamed: list = field(default_factory=list)
    oldest_trained: str | None = None
    batches: int = 0
    retries: list = field(default_factory=list)


class Database:
    """Reads mined PR rows. `connect` is replaced in tests."""

    def __init__(self, dsn=None, table=None, batch=None, retries=None, history_days=None):
        self.dsn = dsn or _env("RIFFLE_DB_DSN")
        self.table = table_name(table or _env("RIFFLE_DB_TABLE", "mined_prs"))
        self.batch = int(batch or _env("RIFFLE_DB_BATCH", 5000))
        self.retries = int(retries or _env("RIFFLE_DB_RETRIES", 4))
        self.history_days = int(history_days if history_days is not None else _env("RIFFLE_HISTORY_DAYS", 365))

    def connect(self):
        import psycopg

        if not self.dsn:
            raise RuntimeError("RIFFLE_DB_DSN is not set")
        return psycopg.connect(self.dsn, connect_timeout=10)

    def _run(self, sql, params, on_batch=None, tenant_id=None):
        """One statement, retried with a growing wait; rows arrive in batches. With `tenant_id`, the transaction
        reads as that tenant under row-level security."""
        waits = []
        for attempt in range(1, self.retries + 1):
            try:
                with self.connect() as conn:
                    if tenant_id is not None:
                        conn.execute("SELECT set_config('app.tenant_id', %s, true)", (str(tenant_id),))
                    with conn.cursor(name=f"riffle_{int(time.time() * 1000)}") as cur:
                        cur.itersize = self.batch
                        cur.execute(sql, params)
                        columns = [c.name for c in cur.description]
                        out, batches = [], 0
                        while True:
                            got = cur.fetchmany(self.batch)
                            if not got:
                                break
                            batches += 1
                            out.extend(got)
                            if on_batch:
                                on_batch(len(out), batches)
                        return pd.DataFrame(out, columns=columns), batches, waits
            except Exception as err:                         # noqa: BLE001  a dropped connection, a restart
                if attempt == self.retries:
                    raise
                wait = min(2 ** attempt, 30)
                waits.append({"attempt": attempt, "error": f"{type(err).__name__}: {err}"[:200], "waited": wait})
                log.warning("database read failed (attempt %s/%s): %s", attempt, self.retries, err)
                time.sleep(wait)

    def _write(self, sql, params, tenant_id=None) -> list[tuple]:
        """One committed write; returns its rows. Not retried: a write that may have landed is not sent twice."""
        with self.connect() as conn:
            if tenant_id is not None:
                conn.execute("SELECT set_config('app.tenant_id', %s, true)", (str(tenant_id),))
            cur = conn.execute(sql, params)
            return list(cur.fetchall()) if cur.description else []

    def repo_model_allowed(self, tenant_id: str) -> bool:
        """Whether the tenant's plan includes a repo's own model; a tenant with no row is free."""
        frame, _, _ = self._run(
            "SELECT e.repo_model FROM plan_entitlements e WHERE e.plan = "
            "COALESCE((SELECT t.plan FROM tenants t WHERE t.tenant_id = %s), 'free')",
            [str(tenant_id)], tenant_id=tenant_id)
        return bool(len(frame) and frame.iloc[0, 0])

    def latest(self, rows: int, repo: str | None = None, on_batch=None, tenant_id: str | None = None) -> Fetched:
        """The latest `rows` PRs (of one repo when given), plus the older PRs their history is counted from.
        With `tenant_id`, the tenant's own rows are read as well as the public corpus."""
        if rows < 1:
            raise ValueError("rows must be at least 1")
        where, params = ('WHERE "repo" = %s', [repo]) if repo else ("", [])
        train, batches, waits = self._run(
            f'SELECT * FROM {self.table} {where} ORDER BY "created_at" DESC LIMIT %s', params + [rows], on_batch, tenant_id)
        train, renamed = restore_case(train)
        if train.empty:
            return Fetched(rows=train, train_prs=0, context_prs=0, repos=0, batches=batches, retries=waits,
                           renamed=renamed)
        train = train.assign(_train_window=True)
        oldest = pd.to_datetime(train["created_at"], utc=True, errors="coerce").min()
        repos = sorted(train["repo"].dropna().unique().tolist())
        context, c_batches, c_waits = self._run(
            f'SELECT * FROM {self.table} WHERE "repo" = ANY(%s) AND "created_at" < %s AND "created_at" >= %s',
            [repos, oldest, oldest - pd.Timedelta(days=self.history_days)], on_batch, tenant_id)
        context, _ = restore_case(context)
        if not context.empty:
            context = context.assign(_train_window=False)
        both = pd.concat([train, context], ignore_index=True) if not context.empty else train
        if "tenant_id" in both.columns:                  # the tenant's own row first, so it wins over the corpus copy
            both = both.assign(_own=both["tenant_id"].notna()).sort_values(
                ["_own", "_train_window"], ascending=False, kind="stable").drop(columns="_own")
        both = both.drop_duplicates(subset=["repo", "pr_number"], keep="first").reset_index(drop=True)
        newest = pd.to_datetime(both["created_at"], utc=True, errors="coerce").max()
        return Fetched(rows=both, train_prs=int(both["_train_window"].sum()),
                       context_prs=int((~both["_train_window"]).sum()), repos=both["repo"].nunique(),
                       newest=None if pd.isna(newest) else str(newest), oldest_trained=str(oldest),
                       batches=batches + c_batches, retries=waits + c_waits, renamed=renamed)
