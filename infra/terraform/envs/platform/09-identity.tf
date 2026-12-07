module "identity" {
  source = "../../modules/service-accounts"

  project_id    = var.project_id
  name_prefix   = local.name
  workload_pool = module.cluster.workload_pool

  topics        = module.pubsub.topics
  subscriptions = module.pubsub.subscriptions
  buckets       = module.storage.names
  secrets       = module.secrets.resource_ids
  tenant_kek_id = module.kms.tenant_kek_id

  services = {
    intake = {
      namespace   = "riffle-serving"
      description = "Webhook front door: verifies, dedupes, publishes"
      publishes   = ["pr-events", "installation-events", "outcome-events"]
      secrets     = ["github-webhook-secret", "redis-auth", "sentry-dsn"] # sentry-dsn: riffle-sentry for riffle-serving
    }
    scorer = {
      namespace   = "riffle-serving"
      description = "Scores each PR (from the pr-miner) with the model in MLflow"
      subscribes  = ["scorer-pr-features"]
      publishes   = ["score-results", "score-log"]
      database    = true
    }
    explainer = {
      namespace   = "riffle-serving"
      description = "Optional AI summary of a score's reasons, for installations that opted in"
      subscribes  = ["explainer-score-results"]
      secrets     = ["llm-api-key", "github-app-private-key"]
      database    = true
      tenant_kek  = true # decrypts an account's own LLM endpoint key (tenant_secrets) for its Ask AI
    }
    app-github = {
      namespace   = "riffle-serving"
      description = "Posts check runs; starts the tenant workflow on install events"
      subscribes  = ["app-score-results", "app-installation-events", "app-outcome-events"]
      secrets     = ["github-app-private-key"]
      database    = true
    }
    app-dashboard = {
      namespace   = "riffle-serving"
      description = "Ranked-queue web page for reviewers"
      secrets     = ["github-app-client-secret", "dashboard-session-key", "redis-auth"]
      database    = true
      # stores an account's own LLM endpoint key in tenant_secrets (external enrichment); cannot decrypt it
      tenant_kek_encrypt = true
    }

    pr-miner = {
      namespace   = "riffle-workers"
      description = "Turns each PR event into a mined_dataset row with the repo miner's code"
      subscribes  = ["pr-miner-pr-events"]
      publishes   = ["pr-features"]
      buckets     = { snapshots = "roles/storage.objectUser" } # repo copies and the history store
      # reads the PR as the GitHub App; sentry-dsn for riffle-workers; gonka-* for opted-in accounts' hosted LLM
      secrets    = ["github-app-private-key", "sentry-dsn", "gonka-private-key", "gonka-address"]
      tenant_kek = true # decrypts an account's own LLM endpoint key (tenant_secrets)
      database   = true # reads each account's enrichment opt-in (tenant_settings) and tenant_secrets
    }
    outcome-labeler = {
      namespace   = "riffle-workers"
      description = "Turns reverts, CI fails and hotfixes into labels"
      subscribes  = ["outcome-labeler-outcome-events"]
      secrets     = ["github-app-private-key"]
      database    = true
    }
    scorelog-writer = {
      namespace   = "riffle-workers"
      description = "Writes the score log to Parquet, encrypted per tenant"
      subscribes  = ["score-log-writer"]
      buckets     = { score-log = "roles/storage.objectCreator" } # adds files, never rewrites
      tenant_kek  = true
      database    = true
    }
    tenant-workflow = {
      namespace   = "riffle-workers"
      description = "Install, suspend and uninstall steps, history backfill"
      publishes   = ["pr-events"]
      buckets = {
        score-log = "roles/storage.objectUser" # deletes a tenant's prefix on uninstall
        snapshots = "roles/storage.objectUser" # writes the backfill
      }
      secrets    = ["github-app-private-key"]
      tenant_kek = true # wraps each new tenant's data key
      database   = true
    }
    tenant-purge = {
      namespace   = "riffle-workers"
      description = "Deletes uninstalled tenants' data after 30 days"
      buckets = {
        score-log = "roles/storage.objectUser" # deletes score_log/tenant=<id>/
        snapshots = "roles/storage.objectUser" # deletes pr-miner-history/<id>/
      }
      database = true # Postgres login with riffle_tenant_purge only (db-migrate/grants.sql), never riffle_app
    }
    db-proxy = {
      namespace     = "riffle-workers"
      description   = "Cloud SQL Proxy pod people reach Postgres through (kubectl port-forward)"
      project_roles = ["roles/cloudsql.client"]
    }
    db-migrate = {
      namespace          = "riffle-workers"
      description        = "Runs infra/db/migrations before each deploy"
      database_superuser = true
    }

    retrain = {
      namespace   = "riffle-ml"
      description = "Decides when to train: new labels, drift, weekly"
      buckets     = { score-log = "roles/storage.objectViewer" }
      database    = true
    }
    trainer = {
      namespace   = "riffle-ml"
      description = "Global training and repo model fits, with the promotion gate"
      buckets = {
        score-log = "roles/storage.objectViewer"
        snapshots = "roles/storage.objectViewer"
        models    = "roles/storage.objectUser"
      }
      tenant_kek = true # decrypts tenants' score log and snapshots
      database   = true
      secrets    = ["sentry-dsn"] # optional error tracking, riffle-sentry for riffle-ml
    }
    mlflow = {
      namespace   = "riffle-ml"
      description = "Model registry: metadata in the mlflow database, files in the models bucket"
      buckets     = { models = "roles/storage.objectUser" }
      database    = true
    }

    loki = {
      namespace   = "observability"
      description = "Stores logs in the loki bucket"
      buckets     = { loki = "roles/storage.objectUser" }
    }
    tempo = {
      namespace   = "observability"
      description = "Stores traces in the tempo bucket"
      buckets     = { tempo = "roles/storage.objectUser" }
    }
    # Also reads the IAP client secret when iap_enabled (infra/k8s/platform/gateway/iap).
    grafana = {
      namespace     = "observability"
      description   = "Dashboards; reads metrics from Managed Prometheus through Cloud Monitoring"
      secrets       = concat(["grafana-admin"], var.iap_enabled ? ["iap-oauth-client-secret"] : [])
      project_roles = ["roles/monitoring.viewer"]
    }
    keda = {
      namespace     = "keda"
      ksa           = "keda-operator"
      description   = "Reads Pub/Sub backlog metrics to scale services"
      project_roles = ["roles/monitoring.viewer"]
    }
  }
}

# Tempo reads its bucket's metadata on start (storage.buckets.get) and crash-loops without it.
resource "google_storage_bucket_iam_member" "tempo_bucket_get" {
  bucket = module.storage.names["tempo"]
  role   = "roles/storage.legacyBucketReader"
  member = "serviceAccount:${module.identity.emails["tempo"]}"
}
