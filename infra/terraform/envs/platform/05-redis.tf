module "redis" {
  source = "../../modules/memorystore"

  project_id          = var.project_id
  region              = var.region
  name                = local.name
  network_id          = module.network.network_id
  tier                = var.redis_tier
  memory_size_gb      = var.redis_memory_size_gb
  deletion_protection = var.redis_deletion_protection
  labels              = local.labels

  depends_on = [module.network]
}
