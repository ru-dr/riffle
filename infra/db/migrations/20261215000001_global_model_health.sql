-- migrate:up

-- The global model's daily health (riffle-outcome-setup-g, ADR 0047): what the health job
-- (pipelines/training/outcome/health.py) measured for the serving global version, pooled over every tenant, and
-- whether a global retrain is due. model_health cannot carry it: that table is one row per tenant and repo under
-- row-level security, and the global model belongs to no tenant.
--
-- A platform table, on purpose without tenant_id and without row-level security (the one exception to the rule in
-- infra/db/README.md): it holds aggregates only (PSI values and counts of PRs and tenants), never a tenant's id,
-- repo or PR. Null is "not measured", never 0 or a pass: status is insufficient_data when nothing could be measured.
CREATE TABLE IF NOT EXISTS global_model_health (
  day date NOT NULL,
  model_version text NOT NULL,                  -- as in score_results: <model>/<version>/<bundle>
  status text NOT NULL CHECK (status IN ('ok','warn','drift','insufficient_data')),
  outcome_psi double precision,                 -- PSI of the predicted outcomes, window against reference
  input_psi jsonb,                              -- {input: PSI} of the model's top inputs
  prs_window integer NOT NULL,
  prs_reference integer NOT NULL,
  tenants integer NOT NULL,                     -- how many tenants the pooled numbers come from
  retrain_due boolean NOT NULL DEFAULT false,
  retrain_reason text,
  checked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (day, model_version)
);

-- The hourly dispatcher (riffle_trainer.dispatch, ADR 0045) starts one global-training Job for a due row and stamps
-- it here, so a row starts at most one retrain: it claims the row (dispatched_at set where it was null) before it
-- creates the Job, and clears the claim again only when the Job could not be created. The health job's re-run of
-- the same day must leave both columns alone (its upsert does not list them).
-- Why the row says what it says, and the platform settings it was measured with, so a retrain can be explained later.
ALTER TABLE global_model_health ADD COLUMN IF NOT EXISTS reasons jsonb;    -- list of plain-words reasons
ALTER TABLE global_model_health ADD COLUMN IF NOT EXISTS settings jsonb;   -- threshold, window_days, reference_days, min_prs
ALTER TABLE global_model_health ADD COLUMN IF NOT EXISTS dispatched_at timestamptz;
ALTER TABLE global_model_health ADD COLUMN IF NOT EXISTS dispatched_job text;   -- the Job's name; null: none

CREATE INDEX IF NOT EXISTS global_model_health_due ON global_model_health (day DESC)
  WHERE retrain_due AND dispatched_at IS NULL;

-- The health job (retrain login) writes the day's row, a re-run replaces it (INSERT ... ON CONFLICT DO UPDATE); the
-- dispatcher (trainer login) reads it and sets dispatched_at. Both logins have riffle_lifecycle (db-migrate
-- grants.sql); grants.sql repeats this grant on every sync, so the rights hold even if a role is recreated.
GRANT SELECT, INSERT, UPDATE ON global_model_health TO riffle_lifecycle;

-- migrate:down

DROP TABLE global_model_health;
