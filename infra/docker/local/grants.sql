-- The local services' login (DB_USER / DB_PASSWORD in .env): riffle_app, so row-level security applies.
SELECT format('CREATE ROLE %I LOGIN', :'login')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'login') \gexec

ALTER ROLE :"login" WITH LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD :'password';
GRANT riffle_app TO :"login";
GRANT riffle_lifecycle TO :"login";
