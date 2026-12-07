"""The tenant's PR comment settings (org_config pr_output), read from Postgres and cached per tenant.

Fail closed: no database, a failed read or an invalid document means no comment; the check run is posted anyway.
"""
from __future__ import annotations

import logging
import os
import threading
import time
from dataclasses import dataclass

log = logging.getLogger("app_github.settings")

QUERY = "SELECT config FROM tenant_settings WHERE tenant_id = %s"
BANDS = ("senior_recommended", "review_first", "standard")
DEFAULT_BANDS = frozenset({"review_first", "senior_recommended"})


@dataclass(frozen=True)
class CommentSettings:
    enabled: bool = False
    bands: frozenset[str] = DEFAULT_BANDS


OFF = CommentSettings()


def from_config(config) -> CommentSettings:
    """pr_output.post_comment and bands_with_comment of an org_config document; off when missing or invalid."""
    if not isinstance(config, dict):
        return OFF
    out = config.get("pr_output")
    if not isinstance(out, dict) or out.get("post_comment") is not True:
        return OFF
    bands = out.get("bands_with_comment", sorted(DEFAULT_BANDS))
    if not isinstance(bands, list) or any(b not in BANDS for b in bands):
        return OFF
    return CommentSettings(enabled=True, bands=frozenset(bands))


class Db:
    """One connection per worker thread; every read runs as the tenant (row-level security)."""

    def __init__(self, conninfo: str):
        self.conninfo = conninfo
        self._local = threading.local()

    def config(self, tenant_id: str):
        import psycopg
        c = getattr(self._local, "conn", None)
        if c is None or c.closed or c.broken:
            c = self._local.conn = psycopg.connect(self.conninfo, autocommit=False, connect_timeout=10)
        try:
            with c.transaction():
                c.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant_id,))
                row = c.execute(QUERY, (tenant_id,)).fetchone()
        except Exception:
            if c.broken:
                self._local.conn = None
            raise
        return row[0] if row else None


class SettingsStore:
    def __init__(self, db, cache_seconds: float = 60.0, max_tenants: int = 1024, now=time.monotonic):
        self.db, self.cache_seconds, self.max_tenants, self.now = db, cache_seconds, max_tenants, now
        self._cache: dict[str, tuple[float, CommentSettings]] = {}
        self._lock = threading.Lock()

    def get(self, tenant_id: str) -> CommentSettings:
        """Never raises."""
        now = self.now()
        with self._lock:
            hit = self._cache.get(tenant_id)
            if hit and now - hit[0] < self.cache_seconds:
                return hit[1]
        try:
            got = from_config(self.db.config(tenant_id))
        except Exception:  # noqa: BLE001  Postgres down: no comment this time, not cached
            log.warning("comment settings not read; no comment", extra={"tenant_id": tenant_id}, exc_info=True)
            return OFF
        with self._lock:
            if len(self._cache) >= self.max_tenants:
                self._cache.pop(min(self._cache, key=lambda k: self._cache[k][0]))
            self._cache[tenant_id] = (now, got)
        return got


def from_env(env=os.environ) -> SettingsStore | None:
    """None when no database is configured: comments stay off."""
    if not env.get("DB_USER") or not env.get("DB_NAME"):
        return None
    from psycopg.conninfo import make_conninfo
    conninfo = make_conninfo(host=env.get("DB_HOST", "127.0.0.1"), port=env.get("DB_PORT", "5432"),
                             user=env["DB_USER"], dbname=env["DB_NAME"], password=env.get("DB_PASSWORD") or None,
                             sslmode=env.get("DB_SSLMODE", "disable"))
    return SettingsStore(Db(conninfo), cache_seconds=float(env.get("SETTINGS_CACHE_SECONDS", "60")))
