module "database" {
  source = "../../modules/cloud-sql"

  project_id          = var.project_id
  region              = var.region
  name                = local.name
  network_id          = module.network.network_id
  tier                = var.db_tier
  availability_type   = var.db_availability_type
  deletion_protection = var.db_deletion_protection
  labels              = local.labels

  iam_users = merge(module.identity.database_users, var.db_people)

  depends_on = [module.network]
}
