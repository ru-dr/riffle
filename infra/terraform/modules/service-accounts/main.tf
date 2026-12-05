resource "google_service_account" "this" {
  for_each = var.services

  project      = var.project_id
  account_id   = "${var.name_prefix}-${each.key}"
  display_name = "${each.key} (${var.name_prefix})"
  description  = each.value.description
}

resource "google_service_account_iam_member" "workload_identity" {
  for_each = var.services

  service_account_id = google_service_account.this[each.key].name
  role               = "roles/iam.workloadIdentityUser"
  member             = "serviceAccount:${var.workload_pool}[${each.value.namespace}/${coalesce(each.value.ksa, each.key)}]"
}
