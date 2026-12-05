-- migrate:up

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'riffle_readonly') THEN
    CREATE ROLE riffle_readonly NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO riffle_readonly;
GRANT EXECUTE ON FUNCTION riffle_current_tenant() TO riffle_readonly;
GRANT SELECT ON tenants, repos, score_results TO riffle_readonly;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO riffle_readonly;

-- migrate:down

ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE SELECT ON TABLES FROM riffle_readonly;
REVOKE SELECT ON tenants, repos, score_results FROM riffle_readonly;
REVOKE EXECUTE ON FUNCTION riffle_current_tenant() FROM riffle_readonly;
REVOKE USAGE ON SCHEMA public FROM riffle_readonly;
