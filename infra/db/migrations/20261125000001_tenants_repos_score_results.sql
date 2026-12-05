-- migrate:up

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'riffle_app') THEN
    CREATE ROLE riffle_app NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

CREATE FUNCTION riffle_current_tenant() RETURNS text
  LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(current_setting('app.tenant_id', true), '') $$;

CREATE TABLE tenants (
  tenant_id     text PRIMARY KEY,
  account_login text NOT NULL,
  account_type  text NOT NULL CHECK (account_type IN ('Organization', 'User')),
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'deleting')),
  installed_at  timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE repos (
  tenant_id      text NOT NULL REFERENCES tenants (tenant_id) ON DELETE CASCADE,
  repo_id        bigint NOT NULL,
  full_name      text NOT NULL,
  default_branch text,
  added_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, repo_id),
  UNIQUE (tenant_id, full_name)
);

CREATE TABLE score_results (
  delivery_id     text PRIMARY KEY,
  tenant_id       text NOT NULL REFERENCES tenants (tenant_id) ON DELETE CASCADE,
  repo            text NOT NULL,
  pr_number       integer NOT NULL CHECK (pr_number > 0),
  head_sha        text NOT NULL,
  risk_score      double precision CHECK (risk_score BETWEEN 0 AND 1),
  rank_band       text CHECK (rank_band IN ('review_first', 'standard', 'senior_recommended')),
  model_version   text,
  layer_weight    double precision CHECK (layer_weight BETWEEN 0 AND 1),
  features        jsonb,
  explanation     text,
  unranked_reason text,
  scored_at       timestamptz NOT NULL,
  CONSTRAINT ranked_or_unranked_with_reason CHECK (
    (risk_score IS NOT NULL AND rank_band IS NOT NULL AND model_version IS NOT NULL AND unranked_reason IS NULL)
    OR (risk_score IS NULL AND rank_band IS NULL AND unranked_reason IS NOT NULL)
  )
);

CREATE INDEX score_results_latest_per_pr ON score_results (tenant_id, repo, pr_number, scored_at DESC);

ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenants
  USING (tenant_id = riffle_current_tenant()) WITH CHECK (tenant_id = riffle_current_tenant());

ALTER TABLE repos ENABLE ROW LEVEL SECURITY;
ALTER TABLE repos FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON repos
  USING (tenant_id = riffle_current_tenant()) WITH CHECK (tenant_id = riffle_current_tenant());

ALTER TABLE score_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE score_results FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON score_results
  USING (tenant_id = riffle_current_tenant()) WITH CHECK (tenant_id = riffle_current_tenant());

GRANT USAGE ON SCHEMA public TO riffle_app;
GRANT EXECUTE ON FUNCTION riffle_current_tenant() TO riffle_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON tenants, repos TO riffle_app;
GRANT SELECT, INSERT ON score_results TO riffle_app;

-- migrate:down

DROP TABLE score_results;
DROP TABLE repos;
DROP TABLE tenants;
DROP FUNCTION riffle_current_tenant();
REVOKE USAGE ON SCHEMA public FROM riffle_app;
