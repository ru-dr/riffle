"""Postgres: outcome_prs (what the labeler knows about a tenant's closed PRs) and the label columns of mined_prs.

Every statement runs in a transaction with app.tenant_id set to the event's tenant, so row-level security keeps each
tenant to its own rows (ADR 0025); the public corpus (tenant_id null) is never touched.
"""
from __future__ import annotations

import json
import threading
from dataclasses import dataclass, field, fields
from datetime import datetime


@dataclass
class PrState:
    tenant_id: str
    repo: str
    pr_number: int
    title: str | None = None
    closed_at: datetime | None = None
    merged_at: datetime | None = None
    merge_commit_sha: str | None = None
    own_commits: list[str] = field(default_factory=list)
    changed_files: list[str] = field(default_factory=list)
    merge_labels: dict | None = None
    days_to_revert: float | None = None
    days_to_hotfix: float | None = None
    ci_required: str | None = None
    ci_optional: str | None = None
    settled: bool = False


COLS = [f.name for f in fields(PrState)]
_SELECT = "SELECT " + ", ".join(COLS) + " FROM outcome_prs "


def _state(row) -> PrState:
    s = PrState(*row)
    s.pr_number = int(s.pr_number)
    s.own_commits, s.changed_files = list(s.own_commits or []), list(s.changed_files or [])
    return s


class Db:
    def __init__(self, conninfo: str):
        self.conninfo = conninfo
        self._local = threading.local()

    def _run(self, tenant_id: str, fn):
        import psycopg
        c = getattr(self._local, "conn", None)
        if c is None or c.closed or c.broken:
            c = self._local.conn = psycopg.connect(self.conninfo, autocommit=False, connect_timeout=10)
        try:
            with c.transaction():
                c.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant_id,))
                return fn(c)
        except Exception:
            if c.broken:
                self._local.conn = None
            raise

    def get(self, tenant_id: str, repo: str, number: int) -> PrState | None:
        row = self._run(tenant_id, lambda c: c.execute(
            _SELECT + "WHERE tenant_id = %s AND repo = %s AND pr_number = %s", (tenant_id, repo, number)).fetchone())
        return _state(row) if row else None

    def put(self, s: PrState) -> None:
        from psycopg.types.json import Jsonb
        vals = [getattr(s, c) for c in COLS]
        vals[COLS.index("merge_labels")] = None if s.merge_labels is None else Jsonb(s.merge_labels)
        sets = ", ".join(f"{c} = EXCLUDED.{c}" for c in COLS[3:])
        self._run(s.tenant_id, lambda c: c.execute(
            f"INSERT INTO outcome_prs ({', '.join(COLS)}) VALUES ({', '.join(['%s'] * len(COLS))}) "
            f"ON CONFLICT (tenant_id, repo, pr_number) DO UPDATE SET {sets}, updated_at = now()", vals))

    def merged_since(self, tenant_id: str, repo: str, since: datetime) -> list[PrState]:
        rows = self._run(tenant_id, lambda c: c.execute(
            _SELECT + "WHERE tenant_id = %s AND repo = %s AND merged_at >= %s ORDER BY merged_at",
            (tenant_id, repo, since)).fetchall())
        return [_state(r) for r in rows]

    def by_merge_sha(self, tenant_id: str, repo: str, sha: str) -> list[PrState]:
        rows = self._run(tenant_id, lambda c: c.execute(
            _SELECT + "WHERE tenant_id = %s AND repo = %s AND merge_commit_sha = %s", (tenant_id, repo, sha)).fetchall())
        return [_state(r) for r in rows]

    def unsettled(self, tenant_id: str, limit: int = 1000) -> list[PrState]:
        rows = self._run(tenant_id, lambda c: c.execute(
            _SELECT + "WHERE tenant_id = %s AND NOT settled ORDER BY updated_at LIMIT %s", (tenant_id, limit)).fetchall())
        return [_state(r) for r in rows]

    def write_mined(self, tenant_id: str, repo: str, number: int, cols: dict) -> bool:
        """Set the label columns of the tenant's mined_prs row; False when the PR has no row yet (the pr-miner or
        the install backfill writes it), so the caller keeps the PR unsettled and writes it again later."""
        names = list(cols)
        types = self._mined_types()
        sql = (f"UPDATE mined_prs SET {', '.join(json.dumps(n) + ' = %s' for n in names)} "
               f"WHERE tenant_id = %s AND repo = %s AND pr_number = %s")
        vals = [to_column(cols[k], types.get(k)) for k in names]
        n = self._run(tenant_id, lambda c: c.execute(sql, vals + [tenant_id, repo, number]).rowcount)
        return n > 0

    def _mined_types(self) -> dict[str, str]:
        if getattr(self, "_types", None) is None:
            rows = self._run("", lambda c: c.execute(
                "SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'mined_prs'"
            ).fetchall())
            self._types = dict(rows)
        return self._types


def to_column(v, data_type: str | None):
    """A value in the column's type. The contract's flat form keeps some flags as numbers (label_ci_fail is a
    double precision 1.0 / 0.0, as the miner's Parquet has it); null stays null."""
    if v is None or isinstance(v, datetime):
        return v
    if data_type == "double precision" and isinstance(v, (bool, int)):
        return float(v)
    if data_type == "bigint" and isinstance(v, bool):
        return int(v)
    return v
