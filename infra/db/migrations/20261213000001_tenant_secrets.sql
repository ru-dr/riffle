-- migrate:up

-- Credentials an account gives Riffle (the key of its own LLM endpoint), encrypted with KMS (TENANT_KEK_ID) and
-- the tenant id and name as associated data. The dashboard encrypts and writes them and shows only whether one is
-- set; only the pr-miner and the explainer (Ask AI on the same endpoint) may decrypt (KMS IAM). Never logged,
-- never shown back.
CREATE TABLE tenant_secrets (
  tenant_id  text NOT NULL REFERENCES tenants (tenant_id) ON DELETE CASCADE,
  name       text NOT NULL CHECK (name IN ('llm_api_key')),
  ciphertext bytea NOT NULL,
  kek_name   text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text NOT NULL CHECK (length(updated_by) BETWEEN 1 AND 39),
  PRIMARY KEY (tenant_id, name)
);

ALTER TABLE tenant_secrets ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_secrets FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenant_secrets
  USING (tenant_id = riffle_current_tenant()) WITH CHECK (tenant_id = riffle_current_tenant());

GRANT SELECT, INSERT, UPDATE, DELETE ON tenant_secrets TO riffle_app;
REVOKE ALL ON tenant_secrets FROM riffle_readonly;

-- migrate:down

DROP TABLE tenant_secrets;
