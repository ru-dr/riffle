module "edge" {
  source = "../../modules/edge"

  project_id            = var.project_id
  name                  = local.name
  github_hook_ranges    = var.github_hook_ranges
  rate_limit_per_minute = var.edge_rate_limit_per_minute
  waf_preview           = var.edge_waf_preview
  domain                = var.domain
  labels                = local.labels

  depends_on = [module.project_services]
}
