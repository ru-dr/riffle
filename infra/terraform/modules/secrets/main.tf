resource "google_secret_manager_secret" "this" {
  for_each = var.secrets

  project   = var.project_id
  secret_id = "${var.name}-${each.key}"

  replication {
    user_managed {
      replicas {
        location = var.region
      }
    }
  }

  labels = merge(var.labels, { source = each.value.set_by })
  annotations = {
    purpose = each.value.purpose
  }
}

resource "google_secret_manager_secret_version" "this" {
  for_each = { for k, s in var.secrets : k => s if s.set_by == "terraform" }

  secret      = google_secret_manager_secret.this[each.key].id
  secret_data = var.values[each.key]
}
