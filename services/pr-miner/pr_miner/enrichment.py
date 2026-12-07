"""External enrichment per account: the miner's LLM flags and OSV lookups, off unless the account opted in.

Opt-in lives in org_rules model.enrichment (tenant_settings.rules; it changes what the model sees). The LLM is
Riffle's hosted one (platform secret) or the account's own OpenAI-compatible endpoint, whose key is stored
encrypted in tenant_secrets (KMS, tenant id as associated data) and never logged. Any doubt means off.
"""
from __future__ import annotations

import logging
import os
import threading
import time
from dataclasses import dataclass

log = logging.getLogger("pr_miner.enrichment")

SECRET_LLM_KEY = "llm_api_key"
HOSTED_MODEL = "Qwen/Qwen3-235B-A22B-Instruct-2507-FP8"


@dataclass(frozen=True)
class Enrichment:
    enabled: bool = False
    provider: str = "hosted"           # hosted | own
    endpoint: str | None = None        # own: OpenAI-compatible base URL
    model: str | None = None
    timeout_s: float = 60.0
    max_concurrent: int = 2
    api_key: str | None = None         # own: decrypted, kept in memory only

    def __repr__(self):                # never print the key
        return f"Enrichment(enabled={self.enabled}, provider={self.provider!r}, endpoint={self.endpoint!r})"


OFF = Enrichment()


def from_rules(rules) -> Enrichment:
    """org_rules model.enrichment, defaults filled; anything unreadable is off."""
    e = ((rules or {}).get("model") or {}).get("enrichment") if isinstance(rules, dict) else None
    if not isinstance(e, dict) or e.get("enabled") is not True:
        return OFF
    num = lambda k, lo, hi, d: e[k] if isinstance(e.get(k), (int, float)) and lo <= e[k] <= hi else d  # noqa: E731
    provider = e.get("llm_provider", "hosted")
    if provider not in ("hosted", "own"):
        return OFF
    return Enrichment(enabled=True, provider=provider, endpoint=e.get("llm_endpoint"), model=e.get("llm_model"),
                      timeout_s=float(num("llm_timeout_seconds", 5, 600, 60)),
                      max_concurrent=int(num("llm_max_concurrent", 1, 16, 2)))


def secret_context(tenant_id: str, name: str) -> bytes:
    """KMS associated data: a secret only decrypts for the tenant and name it was stored for."""
    return f"riffle-tenant-secret:{tenant_id}:{name}".encode()


class Kms:
    def __init__(self, client=None):
        self._client = client

    def decrypt(self, tenant_id: str, name: str, kek_name: str, ciphertext: bytes) -> str:
        if self._client is None:
            from google.cloud import kms
            self._client = kms.KeyManagementServiceClient()
        return self._client.decrypt(request={"name": kek_name, "ciphertext": ciphertext,
                                             "additional_authenticated_data": secret_context(tenant_id, name)}
                                    ).plaintext.decode()


class Db:
    """tenant_settings.rules and tenant_secrets, under row-level security."""

    def __init__(self, conninfo: str):
        self.conninfo = conninfo
        self._local = threading.local()

    def _run(self, tenant_id: str, sql: str, args: tuple):
        import psycopg
        c = getattr(self._local, "conn", None)
        if c is None or c.closed or c.broken:
            c = self._local.conn = psycopg.connect(self.conninfo, autocommit=False, connect_timeout=10)
        with c.transaction():
            c.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant_id,))
            return c.execute(sql, args).fetchone()

    def rules(self, tenant_id: str):
        row = self._run(tenant_id, "SELECT rules FROM tenant_settings WHERE tenant_id = %s", (tenant_id,))
        return row[0] if row else None

    def secret(self, tenant_id: str, name: str):
        row = self._run(tenant_id, "SELECT ciphertext, kek_name FROM tenant_secrets WHERE tenant_id = %s AND name = %s",
                        (tenant_id, name))
        return (bytes(row[0]), row[1]) if row else None


class Store:
    """Each tenant's Enrichment, cached for cache_seconds. Errors: off (and logged), never a crash."""

    def __init__(self, db=None, kms=None, cache_seconds: float = 60.0, now=time.monotonic):
        self.db, self.kms, self.cache_seconds, self.now = db, kms or Kms(), cache_seconds, now
        self._cache: dict[str, tuple[float, Enrichment]] = {}
        self._lock = threading.Lock()

    def get(self, tenant_id: str) -> Enrichment:
        if self.db is None:
            return OFF
        with self._lock:
            hit = self._cache.get(tenant_id)
            if hit and self.now() - hit[0] < self.cache_seconds:
                return hit[1]
        try:
            e = from_rules(self.db.rules(tenant_id))
            if e.enabled and e.provider == "own":
                stored = self.db.secret(tenant_id, SECRET_LLM_KEY)
                key = self.kms.decrypt(tenant_id, SECRET_LLM_KEY, stored[1], stored[0]) if stored else None
                e = Enrichment(**{**e.__dict__, "api_key": key})
        except Exception as err:  # noqa: BLE001  fail closed: nothing leaves the installation
            log.warning("enrichment settings unreadable: off", extra={"tenant_id": tenant_id,
                                                                        "error": type(err).__name__})
            e = OFF
        with self._lock:
            self._cache[tenant_id] = (self.now(), e)
        return e


def apply(st, e: Enrichment, tenant_id: str, env=os.environ) -> tuple:
    """Configure miner settings `st` for this account. Returns the sources to run (library.ENRICHMENT_SOURCES
    subset): () when off or when its LLM cannot be configured."""
    if not e.enabled:
        return ()
    if e.provider == "own":
        if not (e.endpoint and e.api_key and e.model):
            return ()
        st.llm_backend, st.llm_base_url, st.llm_api_key, st.llm_model = "api", e.endpoint, e.api_key, e.model
    else:
        backend = env.get("HOSTED_LLM_BACKEND", "gonka")
        st.llm_backend, st.llm_model = backend, env.get("HOSTED_LLM_MODEL", HOSTED_MODEL)
        if backend == "gonka":
            st.gonka_private_key, st.gonka_address = env.get("GONKA_PRIVATE_KEY"), env.get("GONKA_ADDRESS")
            st.gonka_source_url = env.get("GONKA_SOURCE_URL", st.gonka_source_url)
            st.gonka_endpoint = env.get("GONKA_ENDPOINT") or None
            if not (st.gonka_private_key and st.gonka_address):
                return ()
        else:                                            # a broker with a plain key
            st.llm_base_url, st.llm_api_key = env.get("HOSTED_LLM_BASE_URL"), env.get("HOSTED_LLM_API_KEY")
            if not (st.llm_base_url and st.llm_api_key):
                return ()
    st.enable_llm = st.enable_deps_cve = True
    st.llm_timeout, st.llm_max_attempts = e.timeout_s, 2
    st.llm_concurrency, st.llm_limiter_key = e.max_concurrent, f"tenant:{tenant_id}"
    st.llm_quota_wait = False
    return ("llm", "osv")


def from_env(env=os.environ) -> Store:
    dsn = env.get("RIFFLE_DB_DSN")
    return Store(Db(dsn) if dsn else None, cache_seconds=float(env.get("ENRICHMENT_CACHE_SECONDS", "60")))
