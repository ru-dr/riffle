-- migrate:up

CREATE TABLE tenant_settings (
  tenant_id  text PRIMARY KEY REFERENCES tenants (tenant_id) ON DELETE CASCADE,
  config     jsonb NOT NULL CHECK (jsonb_typeof(config) = 'object'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text NOT NULL CHECK (length(updated_by) BETWEEN 1 AND 39)
);

ALTER TABLE tenant_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenant_settings
  USING (tenant_id = riffle_current_tenant()) WITH CHECK (tenant_id = riffle_current_tenant());

GRANT SELECT, INSERT, UPDATE ON tenant_settings TO riffle_app;

ALTER TABLE repos ADD COLUMN enabled boolean NOT NULL DEFAULT true;

-- migrate:down

ALTER TABLE repos DROP COLUMN enabled;
DROP TABLE tenant_settings;
