-- migrate:up

CREATE TABLE tenant_keys (
  tenant_id   text PRIMARY KEY REFERENCES tenants (tenant_id) ON DELETE CASCADE,
  wrapped_key bytea NOT NULL,    -- the 32-byte AES key, encrypted by kek_name with the tenant id as context
  kek_name    text NOT NULL,     -- the KMS key that wrapped it (projects/.../cryptoKeys/tenant-kek)
  created_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE tenant_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenant_keys
  USING (tenant_id = riffle_current_tenant()) WITH CHECK (tenant_id = riffle_current_tenant());

GRANT SELECT, INSERT ON tenant_keys TO riffle_app;
REVOKE ALL ON tenant_keys FROM riffle_readonly;

-- migrate:down

DROP TABLE tenant_keys;
