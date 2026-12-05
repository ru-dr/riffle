-- migrate:up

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

ALTER TABLE tenant_settings
  ADD COLUMN rules jsonb CHECK (rules IS NULL OR jsonb_typeof(rules) = 'object');

CREATE TABLE model_health (
  tenant_id              text NOT NULL REFERENCES tenants (tenant_id) ON DELETE CASCADE,
  day                    date NOT NULL,
  repo                   text NOT NULL,
  model_name             text NOT NULL,
  model_version          text NOT NULL,          -- as in score_results: <model>/<version>/<bundle>
  status                 text NOT NULL CHECK (status IN ('ok', 'warn', 'drift', 'insufficient_data')),
  reasons                text[] NOT NULL DEFAULT '{}',
  window_days            integer CHECK (window_days > 0),
  reference_days         integer CHECK (reference_days > 0),
  n_window               integer NOT NULL DEFAULT 0 CHECK (n_window >= 0),
  n_reference            integer NOT NULL DEFAULT 0 CHECK (n_reference >= 0),
  prediction_psi         double precision CHECK (prediction_psi >= 0),
  max_feature_psi        double precision CHECK (max_feature_psi >= 0),
  feature_psi            jsonb CHECK (feature_psi IS NULL OR jsonb_typeof(feature_psi) = 'object'),
  outcome_window_days    integer CHECK (outcome_window_days > 0),
  n_outcomes             integer NOT NULL DEFAULT 0 CHECK (n_outcomes >= 0),
  live_skill             double precision,
  live_brier             double precision CHECK (live_brier >= 0),
  live_calibration_error double precision CHECK (live_calibration_error BETWEEN 0 AND 1),
  validation_skill       double precision,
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

GRANT SELECT, INSERT, UPDATE ON model_health TO riffle_app;

-- migrate:down

DROP TABLE model_health;
ALTER TABLE tenant_settings DROP COLUMN rules;
DROP POLICY lifecycle_list_active ON tenants;
REVOKE SELECT (tenant_id, status, plan) ON tenants FROM riffle_lifecycle;
REVOKE USAGE ON SCHEMA public FROM riffle_lifecycle;
