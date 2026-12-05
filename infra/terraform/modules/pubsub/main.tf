locals {
  topics = { for t in var.spec.topics : t.name => t }

  subscriptions = merge([
    for t in var.spec.topics : {
      for s in t.subscriptions : s.name => merge(s, { topic = t.name })
    }
  ]...)

  pubsub_agent = "serviceAccount:service-${data.google_project.this.number}@gcp-sa-pubsub.iam.gserviceaccount.com"
}

data "google_project" "this" {
  project_id = var.project_id
}

resource "google_pubsub_topic" "main" {
  for_each = local.topics

  project = var.project_id
  name    = "${var.name_prefix}-${each.key}"

  message_storage_policy {
    allowed_persistence_regions = [var.region]
  }

  labels = var.labels
}

resource "google_pubsub_topic" "dead_letter" {
  for_each = local.topics

  project = var.project_id
  name    = "${var.name_prefix}-${each.key}-dead-letter"

  message_storage_policy {
    allowed_persistence_regions = [var.region]
  }

  labels = merge(var.labels, { dead_letter = "true" })
}

resource "google_pubsub_subscription" "main" {
  for_each = local.subscriptions

  project = var.project_id
  name    = "${var.name_prefix}-${each.key}"
  topic   = google_pubsub_topic.main[each.value.topic].id

  ack_deadline_seconds       = each.value.ack_deadline_seconds
  enable_message_ordering    = each.value.message_ordering
  message_retention_duration = "${var.message_retention_days * 86400}s" # unacked messages kept this long

  retry_policy {
    minimum_backoff = "${each.value.retry_backoff_seconds[0]}s"
    maximum_backoff = "${each.value.retry_backoff_seconds[1]}s"
  }

  dead_letter_policy {
    dead_letter_topic     = google_pubsub_topic.dead_letter[each.value.topic].id
    max_delivery_attempts = var.spec.dead_letter.max_delivery_attempts
  }

  # Never expire: by default Pub/Sub deletes a subscription unread for 31 days.
  expiration_policy {
    ttl = ""
  }

  labels = merge(var.labels, { consumer = replace(lower(each.value.consumer), "/[^a-z0-9_-]/", "-") })
}

resource "google_pubsub_subscription" "hold" {
  for_each = local.topics

  project = var.project_id
  name    = "${var.name_prefix}-${each.key}-dead-letter-hold"
  topic   = google_pubsub_topic.dead_letter[each.key].id

  ack_deadline_seconds       = 60
  message_retention_duration = "${var.spec.dead_letter.hold_retention_days * 86400}s"

  expiration_policy {
    ttl = ""
  }

  labels = merge(var.labels, { dead_letter = "true" })
}

resource "google_pubsub_topic_iam_member" "dead_letter_publisher" {
  for_each = local.topics

  project = var.project_id
  topic   = google_pubsub_topic.dead_letter[each.key].name
  role    = "roles/pubsub.publisher"
  member  = local.pubsub_agent
}

resource "google_pubsub_subscription_iam_member" "dead_letter_subscriber" {
  for_each = local.subscriptions

  project      = var.project_id
  subscription = google_pubsub_subscription.main[each.key].name
  role         = "roles/pubsub.subscriber"
  member       = local.pubsub_agent
}
