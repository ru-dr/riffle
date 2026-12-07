locals {
  member = { for k, sa in google_service_account.this : k => "serviceAccount:${sa.email}" }

  publish = merge([for s, c in var.services : { for t in c.publishes : "${s}/${t}" => { service = s, topic = t } }]...)

  subscribe = merge([for s, c in var.services : { for sub in c.subscribes : "${s}/${sub}" => { service = s, subscription = sub } }]...)

  bucket = merge([for s, c in var.services : { for b, role in c.buckets : "${s}/${b}" => { service = s, bucket = b, role = role } }]...)

  secret = merge([for s, c in var.services : { for sec in c.secrets : "${s}/${sec}" => { service = s, secret = sec } }]...)

  kms         = { for s, c in var.services : s => c if c.tenant_kek }
  kms_encrypt = { for s, c in var.services : s => c if c.tenant_kek_encrypt && !c.tenant_kek }

  database = merge([for s, c in var.services : {
    for role in ["roles/cloudsql.client", "roles/cloudsql.instanceUser"] : "${s}/${role}" => { service = s, role = role }
  } if c.database || c.database_superuser]...)

  project_role = merge([for s, c in var.services : { for role in c.project_roles : "${s}/${role}" => { service = s, role = role } }]...)
}

resource "google_pubsub_topic_iam_member" "publish" {
  for_each = local.publish

  project = var.project_id
  topic   = var.topics[each.value.topic]
  role    = "roles/pubsub.publisher"
  member  = local.member[each.value.service]
}

resource "google_pubsub_subscription_iam_member" "subscribe" {
  for_each = local.subscribe

  project      = var.project_id
  subscription = var.subscriptions[each.value.subscription]
  role         = "roles/pubsub.subscriber"
  member       = local.member[each.value.service]
}

resource "google_storage_bucket_iam_member" "bucket" {
  for_each = local.bucket

  bucket = var.buckets[each.value.bucket]
  role   = each.value.role
  member = local.member[each.value.service]
}

resource "google_secret_manager_secret_iam_member" "secret" {
  for_each = local.secret

  project   = var.project_id
  secret_id = var.secrets[each.value.secret]
  role      = "roles/secretmanager.secretAccessor"
  member    = local.member[each.value.service]
}

resource "google_kms_crypto_key_iam_member" "tenant_kek" {
  for_each = local.kms

  crypto_key_id = var.tenant_kek_id
  role          = "roles/cloudkms.cryptoKeyEncrypterDecrypter"
  member        = local.member[each.key]
}

# Encrypt only (the dashboard stores an account's own LLM key in tenant_secrets; only the pr-miner decrypts it).
resource "google_kms_crypto_key_iam_member" "tenant_kek_encrypt" {
  for_each = local.kms_encrypt

  crypto_key_id = var.tenant_kek_id
  role          = "roles/cloudkms.cryptoKeyEncrypter"
  member        = local.member[each.key]
}

resource "google_project_iam_member" "database" {
  for_each = local.database

  project = var.project_id
  role    = each.value.role
  member  = local.member[each.value.service]
}

resource "google_project_iam_member" "project_role" {
  for_each = local.project_role

  project = var.project_id
  role    = each.value.role
  member  = local.member[each.value.service]
}
