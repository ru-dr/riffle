-- migrate:up

-- The public corpus load (ADR 0029): rows of mined_prs with tenant_id null are written only by an admin load
-- (pipelines/ingestion/corpus_load). The tenant_isolation policy lets nobody write a null tenant_id, the table owner
-- included (FORCE), so the load gets its own role and policy. Policies add up (OR), so this role reaches the
-- corpus rows only: never a tenant's. Granted to people through db_people in Terraform
-- (database_roles = ["riffle_corpus_loader"]); a loader sets it with SET ROLE.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'riffle_corpus_loader') THEN
    CREATE ROLE riffle_corpus_loader NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO riffle_corpus_loader;
GRANT SELECT, INSERT, UPDATE ON mined_prs TO riffle_corpus_loader;
CREATE POLICY corpus_load ON mined_prs TO riffle_corpus_loader
  USING ("tenant_id" IS NULL) WITH CHECK ("tenant_id" IS NULL);

-- migrate:down

DROP POLICY corpus_load ON mined_prs;
REVOKE SELECT, INSERT, UPDATE ON mined_prs FROM riffle_corpus_loader;
REVOKE USAGE ON SCHEMA public FROM riffle_corpus_loader;
