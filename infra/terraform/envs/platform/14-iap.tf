# Optional: admin tools behind Identity-Aware Proxy. The OAuth client is made by hand (Google removed the
# API for IAP brands and clients for most organisations); terraform stores its secret and grants access.
# The routes and GCPBackendPolicies are in infra/k8s/platform/gateway/iap.

check "iap_client" {
  assert {
    condition     = !var.iap_enabled || (var.iap_oauth_client_id != "" && var.iap_oauth_client_secret != "" && length(var.iap_members) > 0)
    error_message = "iap_enabled needs iap_oauth_client_id, iap_oauth_client_secret and at least one iap_members entry."
  }
}

# Project-wide: GKE names the backend services itself, so a per-backend grant would chase generated names.
resource "google_project_iam_member" "iap_access" {
  for_each = var.iap_enabled ? toset(var.iap_members) : toset([])

  project = var.project_id
  role    = "roles/iap.httpsResourceAccessor"
  member  = each.value
}
