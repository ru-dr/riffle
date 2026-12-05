-- migrate:up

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

CREATE UNIQUE INDEX retrain_requests_one_open ON retrain_requests (tenant_id, repo) WHERE status IN ('pending', 'running');
CREATE INDEX retrain_requests_recent ON retrain_requests (tenant_id, requested_at DESC);

ALTER TABLE retrain_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE retrain_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON retrain_requests
  USING (tenant_id = riffle_current_tenant()) WITH CHECK (tenant_id = riffle_current_tenant());

GRANT SELECT, INSERT ON retrain_requests TO riffle_app;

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
