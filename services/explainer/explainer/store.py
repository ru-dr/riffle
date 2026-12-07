"""explanations and tenants in Postgres, as a riffle_app login: every transaction sets app.tenant_id first, so
row-level security limits each read and write to the one installation (ADR 0025)."""
from __future__ import annotations

import os
import threading
from dataclasses import dataclass

SELECT = """
SELECT e.delivery_id, e.tenant_id, e.repo, e.pr_number, e.model_version, e.reasons, e.attribution,
       e.llm_summary, e.llm_checklist, e.llm_model, e.llm_at, s.rank_band
  FROM explanations e LEFT JOIN score_results s ON s.delivery_id = e.delivery_id
 WHERE e.delivery_id = %s
"""
OPTED_IN = "SELECT ai_review FROM tenants WHERE tenant_id = %s"
# The account's own OpenAI-compatible endpoint (Settings > AI enrichment, org_rules model.enrichment) and its key,
# KMS-encrypted in tenant_secrets with the tenant id and name as associated data (as the pr-miner reads it).
OWN_RULES = "SELECT rules FROM tenant_settings WHERE tenant_id = %s"
OWN_KEY = "SELECT ciphertext, kek_name FROM tenant_secrets WHERE tenant_id = %s AND name = 'llm_api_key'"
# Written once: a second writer finds llm_summary set and changes nothing; REPLACE is for "Regenerate".
SAVE = """
UPDATE explanations SET llm_summary = %s, llm_checklist = %s, llm_model = %s, llm_at = now()
 WHERE delivery_id = %s AND llm_summary IS NULL
RETURNING llm_at
"""
REPLACE = """
UPDATE explanations SET llm_summary = %s, llm_checklist = %s, llm_model = %s, llm_at = now()
 WHERE delivery_id = %s
RETURNING llm_at
"""
COLUMNS = ("delivery_id", "tenant_id", "repo", "pr_number", "model_version", "reasons", "attribution",
           "llm_summary", "llm_checklist", "llm_model", "llm_at", "rank_band")


@dataclass(frozen=True)
class OwnLLM:
    """An account's own endpoint. The key is decrypted per request and kept in memory only."""
    endpoint: str
    model: str
    api_key: str

    def __repr__(self):                    # never print the key
        return f"OwnLLM(endpoint={self.endpoint!r}, model={self.model!r})"


def own_settings(rules) -> tuple[str, str] | None:
    """(endpoint, model) when the account chose its own endpoint; None for Riffle's model."""
    model = rules.get("model") if isinstance(rules, dict) else None
    e = model.get("enrichment") if isinstance(model, dict) else None
    if not isinstance(e, dict) or e.get("llm_provider") != "own":
        return None
    endpoint, model = e.get("llm_endpoint"), e.get("llm_model")
    if not (isinstance(endpoint, str) and endpoint.strip() and isinstance(model, str) and model.strip()):
        return None
    return endpoint.strip(), model.strip()


def secret_context(tenant_id: str, name: str) -> bytes:
    """KMS associated data: a secret only decrypts for the tenant and name it was stored for."""
    return f"riffle-tenant-secret:{tenant_id}:{name}".encode()


class Kms:
    def __init__(self, client=None):
        self._client = client

    def decrypt(self, tenant_id: str, kek_name: str, ciphertext: bytes) -> str:
        if self._client is None:
            from google.cloud import kms
            self._client = kms.KeyManagementServiceClient()
        return self._client.decrypt(request={"name": kek_name, "ciphertext": ciphertext,
                                             "additional_authenticated_data": secret_context(tenant_id, "llm_api_key")}
                                    ).plaintext.decode()


class Store:
    def __init__(self, conninfo: str, kms: Kms | None = None):
        self.conninfo = conninfo
        self.kms = kms or Kms()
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

    def own_llm(self, tenant_id: str) -> OwnLLM | None:
        """The account's own endpoint, or None for the installation's model. Raises when the account chose its own
        endpoint but it cannot be used (no key stored, KMS refused): the caller must then not fall back."""
        row = self._run(tenant_id, lambda c: c.execute(OWN_RULES, (tenant_id,)).fetchone())
        own = own_settings(row[0] if row else None)
        if own is None:
            return None
        stored = self._run(tenant_id, lambda c: c.execute(OWN_KEY, (tenant_id,)).fetchone())
        if not stored:
            raise LookupError("own endpoint chosen but no key stored")
        return OwnLLM(own[0], own[1], self.kms.decrypt(tenant_id, stored[1], bytes(stored[0])))

    def explanation(self, tenant_id: str, delivery_id: str) -> dict | None:
        row = self._run(tenant_id, lambda c: c.execute(SELECT, (delivery_id,)).fetchone())
        return dict(zip(COLUMNS, row)) if row else None

    def save_summary(self, tenant_id: str, delivery_id: str, summary: str, checklist: list[str], model: str,
                     overwrite: bool = False):
        """The new llm_at, or None when nothing was written (a summary was there already and overwrite is off)."""
        from psycopg.types.json import Jsonb
        row = self._run(tenant_id, lambda c: c.execute(
            REPLACE if overwrite else SAVE, (summary, Jsonb(checklist), model, delivery_id)).fetchone())
        return row[0] if row else None


def from_env() -> Store:
    from psycopg.conninfo import make_conninfo
    env = os.environ
    return Store(make_conninfo(host=env.get("DB_HOST", "127.0.0.1"), port=env.get("DB_PORT", "5432"),
                               user=env["DB_USER"], dbname=env["DB_NAME"], password=env.get("DB_PASSWORD") or None,
                               sslmode=env.get("DB_SSLMODE", "disable")))
