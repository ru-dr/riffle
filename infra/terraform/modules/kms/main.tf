# Key rings can never be deleted; the suffix allows re-creating the environment.
resource "random_id" "suffix" {
  byte_length = 2
}

resource "google_kms_key_ring" "this" {
  project  = var.project_id
  name     = "${var.name}-${random_id.suffix.hex}"
  location = var.region
}

resource "google_kms_crypto_key" "tenant_kek" {
  name     = "tenant-kek"
  key_ring = google_kms_key_ring.this.id
  purpose  = "ENCRYPT_DECRYPT"

  rotation_period = "${var.rotation_days * 86400}s"

  destroy_scheduled_duration = "${var.destroy_scheduled_days * 86400}s"

  version_template {
    algorithm        = "GOOGLE_SYMMETRIC_ENCRYPTION"
    protection_level = var.protection_level
  }

  labels = var.labels
}
