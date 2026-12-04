-- migrate:up

-- An installation's own settings, edited on the dashboard's Settings page (ADR 0036). config is an
-- org_config document (contracts/org_config.schema.json) holding only the keys the page writes:
--   schema_version, ranking.mode, rank_bands.percentile.{senior_recommended,review_first}_top_fraction,
--   rank_bands.min_scored_prs
-- The dashboard validates it before writing; the scorer validates it again when it reads it and uses
-- the defaults for anything it cannot read (fail open). No row means the defaults. Settings only
-- order and band the queue: they never change what the model sees (that is org_rules).
CREATE TABLE tenant_settings (
  tenant_id  text PRIMARY KEY REFERENCES tenants (tenant_id) ON DELETE CASCADE,
  config     jsonb NOT NULL CHECK (jsonb_typeof(config) = 'object'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- The GitHub login of the admin who saved them last.
  updated_by text NOT NULL CHECK (length(updated_by) BETWEEN 1 AND 39)
);

ALTER TABLE tenant_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenant_settings
  USING (tenant_id = riffle_current_tenant()) WITH CHECK (tenant_id = riffle_current_tenant());

-- The dashboard writes its own tenant's row (row-level security); nothing deletes it but the
-- tenant's own deletion (ON DELETE CASCADE). riffle_readonly reads it through its default
-- privileges (20261127000001_readonly_role.sql).
GRANT SELECT, INSERT, UPDATE ON tenant_settings TO riffle_app;

-- Per-repository switch. A repository turned off is still scored and shown: its PRs are stored
-- unranked with reason repo_disabled (contracts/score_result.schema.json 1.2), never hidden. A repo
-- that is off does not count toward the free plan's ranked repositories (plan_entitlements.max_repos).
-- The installation worker upserts repos on conflict without touching this column, so a reinstall
-- keeps it.
ALTER TABLE repos ADD COLUMN enabled boolean NOT NULL DEFAULT true;

-- migrate:down

ALTER TABLE repos DROP COLUMN enabled;
DROP TABLE tenant_settings;
