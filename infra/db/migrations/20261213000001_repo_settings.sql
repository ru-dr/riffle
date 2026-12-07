-- migrate:up

-- .github/riffle.yml as read from each repository's default branch; scope 'org' is the account's .github repo.
-- config is the last valid file (merged at read time); error is set while the current file is invalid.
CREATE TABLE repo_settings (
  tenant_id  text NOT NULL REFERENCES tenants (tenant_id) ON DELETE CASCADE,
  full_name  text NOT NULL,
  scope      text NOT NULL CHECK (scope IN ('org', 'repo')),
  config     jsonb CHECK (config IS NULL OR jsonb_typeof(config) = 'object'),
  file_sha   text,
  error      text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, full_name),
  CHECK (config IS NOT NULL OR error IS NOT NULL)
);

CREATE UNIQUE INDEX repo_settings_one_org ON repo_settings (tenant_id) WHERE scope = 'org';

ALTER TABLE repo_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE repo_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON repo_settings
  USING (tenant_id = riffle_current_tenant()) WITH CHECK (tenant_id = riffle_current_tenant());

GRANT SELECT, INSERT, UPDATE, DELETE ON repo_settings TO riffle_app;

-- migrate:down

DROP TABLE repo_settings;
