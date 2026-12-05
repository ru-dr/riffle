locals {
  grants = { for pair in setproduct(var.members, var.roles) : "${pair[0]} ${pair[1]}" => { member = pair[0], role = pair[1] } }
}

resource "google_project_iam_member" "this" {
  for_each = local.grants

  project = var.project_id
  role    = each.value.role
  member  = each.value.member
}

resource "google_storage_bucket_iam_member" "state" {
  for_each = var.state_bucket == "" ? toset([]) : toset(var.members)

  bucket = var.state_bucket
  role   = "roles/storage.objectViewer"
  member = each.value
}
