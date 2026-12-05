module "storage" {
  source = "../../modules/storage-buckets"

  project_id    = var.project_id
  location      = var.region
  name_prefix   = "${var.project_id}-${var.environment}"
  force_destroy = var.storage_force_destroy
  labels        = local.labels

  buckets = {
    "score-log" = {
      purpose             = "Score log: every score with the features the scorer saw, Parquet per tenant and day"
      nearline_after_days = 90
    }
    "models" = {
      purpose                  = "Model registry artifacts: global models and repo models"
      versioning               = true
      noncurrent_versions_kept = 5
    }
    "snapshots" = {
      purpose             = "Training snapshots and backfill output"
      nearline_after_days = 30
    }
    "loki" = {
      purpose           = "Loki log chunks"
      delete_after_days = var.log_retention_days + 1
    }
    "tempo" = {
      purpose           = "Tempo traces"
      delete_after_days = var.trace_retention_days + 1
    }
  }

  depends_on = [module.project_services]
}
