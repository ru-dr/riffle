-- The local login the services use, run by the `grants` step of compose.yaml after the migrations (the local
-- counterpart of infra/k8s/platform/db-migrate/grants.sql). Its name and password come from DB_USER and
-- DB_PASSWORD in .env. It is a member of riffle_app, so row-level security applies to it, and of riffle_lifecycle,
-- like the cluster's retrain and trainer logins. Re-running is safe.
SELECT format('CREATE ROLE %I LOGIN', :'login')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'login') \gexec

ALTER ROLE :"login" WITH LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD :'password';
GRANT riffle_app TO :"login";
GRANT riffle_lifecycle TO :"login";
