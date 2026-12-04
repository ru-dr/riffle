-- migrate:up

-- The model lifecycle (ADR 0037): drift, live calibration and skill, automatic rollback and scheduled retraining,
-- each set per tenant. Three pieces:
--   - riffle_lifecycle, a role that may list the active tenants, so the daily health job and the retrain job can
--     visit each one in turn (under row-level security a riffle_app login sees no tenant until it sets one);
--   - tenant_settings.rules, a tenant's own org_rules document beside the org_config document the dashboard's
--     Settings page already keeps in tenant_settings.config (20261207000001, ADR 0036);
--   - model_health, one row per tenant, day, repo and serving model version: what the health job measured.

-- Listing tenants, nothing more: a policy on tenants for this role only (policies add up, so a login in both
-- riffle_app and riffle_lifecycle sees the active tenants' rows), and no grant on any tenant's data. Each tenant's
-- rows are still read with app.tenant_id set. Granted to the retrain and trainer logins in db-migrate grants.sql.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'riffle_lifecycle') THEN
    CREATE ROLE riffle_lifecycle NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO riffle_lifecycle;
GRANT SELECT (tenant_id, status, plan) ON tenants TO riffle_lifecycle;
CREATE POLICY lifecycle_list_active ON tenants FOR SELECT TO riffle_lifecycle USING (status = 'active');

-- A tenant's org_rules document (contracts/org_rules.schema.json), partial over the contract defaults: today the
-- model.lifecycle block the lifecycle jobs read (health.py, promote.py through health.py, the retrain job). Null is
-- "not set": every key at its default. The table, its row-level security and its grants are 20261207000001's; the
-- dashboard's upsert of config leaves this column alone.
ALTER TABLE tenant_settings
  ADD COLUMN rules jsonb CHECK (rules IS NULL OR jsonb_typeof(rules) = 'object');

-- What the health job (pipelines/training/outcome/health.py) measured. Null is "not measured" (too few PRs or
-- outcomes, or switched off), never 0 or a pass: status is insufficient_data when nothing could be measured.
CREATE TABLE model_health (
  tenant_id              text NOT NULL REFERENCES tenants (tenant_id) ON DELETE CASCADE,
  day                    date NOT NULL,
  repo                   text NOT NULL,
  model_name             text NOT NULL,
  model_version          text NOT NULL,          -- as in score_results: <model>/<version>/<bundle>
  status                 text NOT NULL CHECK (status IN ('ok', 'warn', 'drift', 'insufficient_data')),
  reasons                text[] NOT NULL DEFAULT '{}',
  -- drift (org_config monitoring.drift): the window against the reference period before it
  window_days            integer CHECK (window_days > 0),
  reference_days         integer CHECK (reference_days > 0),
  n_window               integer NOT NULL DEFAULT 0 CHECK (n_window >= 0),
  n_reference            integer NOT NULL DEFAULT 0 CHECK (n_reference >= 0),
  prediction_psi         double precision CHECK (prediction_psi >= 0),
  max_feature_psi        double precision CHECK (max_feature_psi >= 0),
  feature_psi            jsonb CHECK (feature_psi IS NULL OR jsonb_typeof(feature_psi) = 'object'),
  -- live outcomes (org_rules model.lifecycle.auto_rollback.window_days): first scores whose outcome is known
  outcome_window_days    integer CHECK (outcome_window_days > 0),
  n_outcomes             integer NOT NULL DEFAULT 0 CHECK (n_outcomes >= 0),
  live_skill             double precision,
  live_brier             double precision CHECK (live_brier >= 0),
  live_calibration_error double precision CHECK (live_calibration_error BETWEEN 0 AND 1),
  validation_skill       double precision,
  -- what follows: a retrain the retrain job runs, a rollback promote.py applies
  retrain_reason         text CHECK (retrain_reason IN ('schedule', 'drift')),
  rollback_reason        text,
  computed_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, day, repo, model_version)
);

CREATE INDEX model_health_recent ON model_health (tenant_id, repo, day DESC);

ALTER TABLE model_health ENABLE ROW LEVEL SECURITY;
ALTER TABLE model_health FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON model_health
  USING (tenant_id = riffle_current_tenant()) WITH CHECK (tenant_id = riffle_current_tenant());

-- A re-run on the same day replaces that day's row (INSERT ... ON CONFLICT DO UPDATE); rows go with the tenant.
GRANT SELECT, INSERT, UPDATE ON model_health TO riffle_app;

-- migrate:down

DROP TABLE model_health;
ALTER TABLE tenant_settings DROP COLUMN rules;
DROP POLICY lifecycle_list_active ON tenants;
REVOKE SELECT (tenant_id, status, plan) ON tenants FROM riffle_lifecycle;
REVOKE USAGE ON SCHEMA public FROM riffle_lifecycle;
