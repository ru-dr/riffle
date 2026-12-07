-- Database roles per service, granted after the migrations. Users must match the service
-- accounts with database = true in infra/terraform/envs/platform/09-identity.tf.

GRANT riffle_app TO "riffle-__ENVIRONMENT__-scorer@__GCP_PROJECT__.iam";
GRANT riffle_app TO "riffle-__ENVIRONMENT__-app-github@__GCP_PROJECT__.iam";
GRANT riffle_app TO "riffle-__ENVIRONMENT__-app-dashboard@__GCP_PROJECT__.iam";
GRANT riffle_app TO "riffle-__ENVIRONMENT__-outcome-labeler@__GCP_PROJECT__.iam";
GRANT riffle_app TO "riffle-__ENVIRONMENT__-tenant-workflow@__GCP_PROJECT__.iam";
GRANT riffle_app TO "riffle-__ENVIRONMENT__-scorelog-writer@__GCP_PROJECT__.iam";
GRANT riffle_app TO "riffle-__ENVIRONMENT__-pr-miner@__GCP_PROJECT__.iam";  -- enrichment opt-in and tenant_secrets
GRANT riffle_app TO "riffle-__ENVIRONMENT__-retrain@__GCP_PROJECT__.iam";
GRANT riffle_app TO "riffle-__ENVIRONMENT__-trainer@__GCP_PROJECT__.iam";
GRANT riffle_lifecycle TO "riffle-__ENVIRONMENT__-retrain@__GCP_PROJECT__.iam";
GRANT riffle_lifecycle TO "riffle-__ENVIRONMENT__-trainer@__GCP_PROJECT__.iam";
GRANT riffle_lifecycle TO "riffle-__ENVIRONMENT__-tenant-workflow@__GCP_PROJECT__.iam";
GRANT riffle_retrain_worker TO "riffle-__ENVIRONMENT__-trainer@__GCP_PROJECT__.iam";
-- These users may not exist yet.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'riffle-__ENVIRONMENT__-explainer@__GCP_PROJECT__.iam') THEN
    GRANT riffle_app TO "riffle-__ENVIRONMENT__-explainer@__GCP_PROJECT__.iam";
  END IF;
  -- The purge's user (a newer service account) has riffle_tenant_purge only: no riffle_app, so no tenant's data
  -- beyond what that role's policies allow.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'riffle-__ENVIRONMENT__-tenant-purge@__GCP_PROJECT__.iam') THEN
    GRANT riffle_tenant_purge TO "riffle-__ENVIRONMENT__-tenant-purge@__GCP_PROJECT__.iam";
  END IF;
END
$$;

\connect mlflow
GRANT ALL ON DATABASE mlflow TO "riffle-__ENVIRONMENT__-mlflow@__GCP_PROJECT__.iam";
GRANT ALL ON SCHEMA public TO "riffle-__ENVIRONMENT__-mlflow@__GCP_PROJECT__.iam";
