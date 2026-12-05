-- migrate:up

-- "Retrain now" (ADR 0043): a request from the dashboard's Model section to retrain one repo's own model, outside
-- the health check's schedule. model_health cannot carry it (its retrain_reason is the health check's decision,
-- the check rewrites the day's row at 05:00 and the daily retrain reads only today's rows), so requests have their
-- own table. The dashboard (riffle_app) inserts a pending row; python -m riffle_trainer.retrain claims it (running),
-- trains the repo as an ordinary repo run with reason manual, and records the outcome (done, failed or refused).
-- A retrain registers a version without an alias; promote-models still decides whether it serves.
CREATE TABLE retrain_requests (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id          text NOT NULL REFERENCES tenants (tenant_id) ON DELETE CASCADE,
  repo               text NOT NULL,                 -- owner/name, as in score_results and model_health
  requested_by       text NOT NULL,                 -- the GitHub login that pressed the button
  requested_at       timestamptz NOT NULL DEFAULT now(),
  status             text NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'running', 'done', 'failed', 'refused')),
  started_at         timestamptz,
  handled_at         timestamptz,                   -- when it ended: done, failed or refused
  registered_version text,                          -- the MLflow version a done run registered; null: none
  error              text,
  CHECK ((status IN ('pending', 'running')) = (handled_at IS NULL))
);

-- At most one open request per repo: a second press while one is pending or running is refused by the database
-- as well as by the dashboard.
CREATE UNIQUE INDEX retrain_requests_one_open ON retrain_requests (tenant_id, repo) WHERE status IN ('pending', 'running');
CREATE INDEX retrain_requests_recent ON retrain_requests (tenant_id, requested_at DESC);

ALTER TABLE retrain_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE retrain_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON retrain_requests
  USING (tenant_id = riffle_current_tenant()) WITH CHECK (tenant_id = riffle_current_tenant());

-- The dashboard asks and reads; it never changes a request once made.
GRANT SELECT, INSERT ON retrain_requests TO riffle_app;

-- The retrain job moves a request along. Its own role, granted to the trainer login only (db-migrate grants.sql),
-- because the dashboard's login is riffle_app as well. Row-level security still applies: the job sets
-- app.tenant_id for each tenant, as for model_health.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'riffle_retrain_worker') THEN
    CREATE ROLE riffle_retrain_worker NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO riffle_retrain_worker;
GRANT SELECT ON retrain_requests TO riffle_retrain_worker;
GRANT UPDATE (status, started_at, handled_at, registered_version, error) ON retrain_requests TO riffle_retrain_worker;

-- migrate:down

DROP TABLE retrain_requests;
REVOKE USAGE ON SCHEMA public FROM riffle_retrain_worker;
