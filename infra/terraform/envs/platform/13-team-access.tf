module "team_access" {
  source = "../../modules/team-access"

  project_id   = var.project_id
  members      = var.team_members
  state_bucket = var.state_bucket

  depends_on = [module.project_services]
}
