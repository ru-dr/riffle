"""explanations and tenants in Postgres, as a riffle_app login: every transaction sets app.tenant_id first, so
row-level security limits each read and write to the one installation (ADR 0025)."""
from __future__ import annotations

import os
import threading

SELECT = """
SELECT e.delivery_id, e.tenant_id, e.repo, e.pr_number, e.model_version, e.reasons, e.attribution, e.llm_summary
  FROM explanations e WHERE e.delivery_id = %s
"""
OPTED_IN = "SELECT ai_review FROM tenants WHERE tenant_id = %s"
# Only the llm_* columns, only once: a second writer finds llm_summary set and changes nothing.
SAVE = """
UPDATE explanations SET llm_summary = %s, llm_checklist = %s, llm_model = %s, llm_at = now()
 WHERE delivery_id = %s AND llm_summary IS NULL
"""
COLUMNS = ("delivery_id", "tenant_id", "repo", "pr_number", "model_version", "reasons", "attribution", "llm_summary")


class Store:
    def __init__(self, conninfo: str):
        self.conninfo = conninfo
        self._local = threading.local()

    def _conn(self):
        import psycopg
        c = getattr(self._local, "conn", None)
        if c is None or c.closed or c.broken:
            c = self._local.conn = psycopg.connect(self.conninfo, autocommit=False, connect_timeout=10)
        return c

    def _run(self, tenant_id: str, fn):
        conn = self._conn()
        try:
            with conn.transaction():
                conn.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant_id,))
                return fn(conn)
        except Exception:
            if conn.broken:
                self._local.conn = None
            raise

    def opted_in(self, tenant_id: str) -> bool:
        """tenants.ai_review; an installation with no row has not opted in."""
        row = self._run(tenant_id, lambda c: c.execute(OPTED_IN, (tenant_id,)).fetchone())
        return bool(row and row[0])

    def explanation(self, tenant_id: str, delivery_id: str) -> dict | None:
        row = self._run(tenant_id, lambda c: c.execute(SELECT, (delivery_id,)).fetchone())
        return dict(zip(COLUMNS, row)) if row else None

    def save_summary(self, tenant_id: str, delivery_id: str, summary: str, checklist: list[str], model: str) -> bool:
        from psycopg.types.json import Jsonb
        return self._run(tenant_id, lambda c: c.execute(
            SAVE, (summary, Jsonb(checklist), model, delivery_id)).rowcount == 1)


def from_env() -> Store:
    from psycopg.conninfo import make_conninfo
    env = os.environ
    return Store(make_conninfo(host=env.get("DB_HOST", "127.0.0.1"), port=env.get("DB_PORT", "5432"),
                               user=env["DB_USER"], dbname=env["DB_NAME"], password=env.get("DB_PASSWORD") or None,
                               sslmode=env.get("DB_SSLMODE", "disable")))
