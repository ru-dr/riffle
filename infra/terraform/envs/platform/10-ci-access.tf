module "artifact_registry" {
  source = "../../modules/artifact-registry"

  project_id = var.project_id
  region     = var.region
  name       = local.name
  labels     = local.labels

  depends_on = [module.project_services]
}

module "github_ci" {
  source = "../../modules/github-oidc"

  project_id          = var.project_id
  region              = var.region
  name                = local.name
  repository          = var.github_repository
  terraform_ref       = var.terraform_deploy_ref
  artifact_repository = module.artifact_registry.repository

  terraform_roles = [
    "roles/editor",
    "roles/resourcemanager.projectIamAdmin",
    "roles/iam.serviceAccountAdmin",
    "roles/iam.workloadIdentityPoolAdmin",
    "roles/pubsub.admin",
    "roles/storage.admin",
    "roles/secretmanager.admin",
    "roles/cloudkms.admin",
    "roles/container.admin",
  ]

  depends_on = [module.project_services]
}
