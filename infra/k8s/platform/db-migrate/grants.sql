-- Database roles of the services, granted after the migrations have run (riffle_app is created
-- by the first migration, so it cannot be granted before). Re-running is safe: granting a role a
-- user already has only prints a notice.
--
-- Users are the Google service accounts of infra/terraform/envs/staging/09-identity.tf with
-- database = true, without ".gserviceaccount.com". Keep the two lists in step.

-- Services bound by row-level security (ADR 0025): riffle_app only, never cloudsqlsuperuser.
GRANT riffle_app TO "riffle-staging-scorer@riffle-infra-platform.iam";
GRANT riffle_app TO "riffle-staging-app-github@riffle-infra-platform.iam";
GRANT riffle_app TO "riffle-staging-app-dashboard@riffle-infra-platform.iam";
GRANT riffle_app TO "riffle-staging-outcome-labeler@riffle-infra-platform.iam";
GRANT riffle_app TO "riffle-staging-tenant-workflow@riffle-infra-platform.iam";
GRANT riffle_app TO "riffle-staging-scorelog-writer@riffle-infra-platform.iam";
GRANT riffle_app TO "riffle-staging-pr-miner@riffle-infra-platform.iam";  -- enrichment opt-in and tenant_secrets
GRANT riffle_app TO "riffle-staging-retrain@riffle-infra-platform.iam";
GRANT riffle_app TO "riffle-staging-trainer@riffle-infra-platform.iam";
-- The daily model-health job (retrain) and the retrain job (trainer) visit every active tenant in turn (ADR 0037):
-- riffle_lifecycle lets them list the active tenants, and nothing more; each tenant's rows are still read with
-- app.tenant_id set (migration 20261208000001).
GRANT riffle_lifecycle TO "riffle-staging-retrain@riffle-infra-platform.iam";
GRANT riffle_lifecycle TO "riffle-staging-trainer@riffle-infra-platform.iam";
-- The history backfill (repo-backfill CronJob, ADR 0040) visits every active tenant the same way.
GRANT riffle_lifecycle TO "riffle-staging-tenant-workflow@riffle-infra-platform.iam";
-- The retrain job (trainer) moves "Retrain now" requests along (ADR 0043); the dashboard only inserts them.
GRANT riffle_retrain_worker TO "riffle-staging-trainer@riffle-infra-platform.iam";
-- The global model's health (ADR 0047, migration 20261215000001): health.py (retrain login) writes the day's row,
-- the hourly dispatcher (trainer login) marks a due row dispatched. Both logins have riffle_lifecycle (above); the
-- table is a platform table of aggregates, without tenant_id or row-level security.
GRANT SELECT, INSERT, UPDATE ON global_model_health TO riffle_lifecycle;
-- The explainer is optional (ADR 0034): its user exists only once Terraform has created it, so the
-- grant waits for it instead of failing the whole job.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'riffle-staging-explainer@riffle-infra-platform.iam') THEN
    GRANT riffle_app TO "riffle-staging-explainer@riffle-infra-platform.iam";
  END IF;
  -- The purge's user (a newer service account) has riffle_tenant_purge only: no riffle_app, so no tenant's data
  -- beyond what that role's policies allow.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'riffle-staging-tenant-purge@riffle-infra-platform.iam') THEN
    GRANT riffle_tenant_purge TO "riffle-staging-tenant-purge@riffle-infra-platform.iam";
  END IF;
END
$$;

-- MLflow keeps the model registry in its own database and creates its own tables there.
\connect mlflow
GRANT ALL ON DATABASE mlflow TO "riffle-staging-mlflow@riffle-infra-platform.iam";
GRANT ALL ON SCHEMA public TO "riffle-staging-mlflow@riffle-infra-platform.iam";
