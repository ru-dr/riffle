-- migrate:up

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
