# Phase 9: one Google service account per service, linked to its Kubernetes service account
# (Workload Identity), with only what it needs. This file is the answer to "what may service X
# touch?". Namespaces are created in phase 12; names here must match them.
#
# Bucket roles: objectViewer = read, objectCreator = add new files only, objectUser = read,
# write and delete.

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
    # ---- riffle-serving: the live path ----
    intake = {
      namespace   = "riffle-serving"
      description = "Webhook front door: verifies, dedupes, publishes"
      publishes   = ["pr-events", "installation-events", "outcome-events"]
      secrets     = ["github-webhook-secret", "redis-auth"]
    }
    scorer = {
      namespace   = "riffle-serving"
      description = "Scores each PR (from the pr-miner) with the model in MLflow"
      subscribes  = ["scorer-pr-features"]
      publishes   = ["score-results", "score-log"]
      # History comes from mined_prs in Postgres (ADR 0029) and the model through MLflow
      # (--serve-artifacts), so no bucket; the PR comes from the pr-miner, so no GitHub key.
      database = true
    }
    explainer = {
      namespace   = "riffle-serving"
      description = "Optional AI summary of a score's reasons, for installations that opted in (ADR 0034)"
      subscribes  = ["explainer-score-results"]
      # The Anthropic key, and the App key for the PR's title and diff. The reasons themselves are
      # written by the scorer; the explainer fills in only explanations.llm_* (ADR 0034).
      secrets    = ["anthropic-api-key", "github-app-private-key"]
      database   = true
      tenant_kek = true # decrypts an account's own LLM endpoint key (tenant_secrets) for its Ask AI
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

    # ---- riffle-workers: background work ----
    pr-miner = {
      namespace   = "riffle-workers"
      description = "Turns each PR event into a mined_dataset row with the repo miner's code (ADR 0027)"
      subscribes  = ["pr-miner-pr-events"]
      publishes   = ["pr-features"]
      buckets     = { snapshots = "roles/storage.objectUser" } # repo copies and the history store
      # reads the PR as the GitHub App; gonka-* for opted-in accounts' hosted LLM
      secrets    = ["github-app-private-key", "gonka-private-key", "gonka-address"]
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
      description = "Writes the score log to Parquet, encrypted per tenant (ADR 0024)"
      subscribes  = ["score-log-writer"]
      buckets     = { score-log = "roles/storage.objectCreator" } # adds files, never rewrites
      tenant_kek  = true
      database    = true # reads, or makes, the tenant's data key in tenant_keys (ADR 0028)
    }
    tenant-workflow = {
      namespace   = "riffle-workers"
      description = "Install, suspend and uninstall steps, history backfill (ADR 0025, ADR 0040)"
      publishes   = ["pr-events"] # the backfill rescores a repo's open PRs (ADR 0040)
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
    # The on-demand proxy pod people connect through (infra/k8s/tools/db-proxy.yaml): may open a
    # connection to the instance, has no database login, so each person logs in as themselves.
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

    # ---- riffle-ml: training ----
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
    }
    mlflow = {
      namespace   = "riffle-ml"
      description = "Model registry: metadata in the mlflow database, files in the models bucket"
      buckets     = { models = "roles/storage.objectUser" }
      database    = true
    }

    # ---- observability and platform ----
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
    grafana = {
      namespace     = "observability"
      description   = "Dashboards; reads metrics from Managed Prometheus through Cloud Monitoring"
      secrets       = ["grafana-admin"]
      project_roles = ["roles/monitoring.viewer"]
    }
    keda = {
      namespace     = "keda"
      ksa           = "keda-operator"
      description   = "Reads Pub/Sub backlog metrics to scale services"
      project_roles = ["roles/monitoring.viewer"]
    }
    # Argo CD Image Updater (infra/k8s/apps/staging/17-image-updater.yaml, ADR 0042): lists the
    # tags of the service images to deploy the newest. Reads the registry only (below).
    image-updater = {
      namespace   = "argocd"
      ksa         = "argocd-image-updater"
      description = "Lists image tags in Artifact Registry so staging deploys new builds"
    }
  }
}

# Image Updater may read the riffle-staging repository (tags and manifests), nothing else: no
# project role, so no other repository and no push.
resource "google_artifact_registry_repository_iam_member" "image_updater_reads" {
  project    = var.project_id
  location   = var.region
  repository = module.artifact_registry.repository
  role       = "roles/artifactregistry.reader"
  member     = "serviceAccount:${module.identity.emails["image-updater"]}"
}

# Tempo's GCS backend reads the bucket's metadata when it starts (storage.buckets.get), which the
# object roles above do not include, and it crash-loops without it. legacyBucketReader on its own
# bucket adds buckets.get and objects.list, nothing more. Loki does not need it.
resource "google_storage_bucket_iam_member" "tempo_bucket_get" {
  bucket = module.storage.names["tempo"]
  role   = "roles/storage.legacyBucketReader"
  member = "serviceAccount:${module.identity.emails["tempo"]}"
}
