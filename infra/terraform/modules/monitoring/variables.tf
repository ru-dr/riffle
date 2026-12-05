variable "project_id" {
  description = "GCP project."
  type        = string
}

variable "name" {
  description = "Environment name prefix (riffle-prod); also the prefix of the Pub/Sub subscriptions watched."
  type        = string
}

variable "ingress_ip" {
  description = "Public IP of the load balancer (edge module), checked by the uptime check."
  type        = string
}

variable "alert_emails" {
  description = "Addresses alerts are emailed to. Empty: alerts still show in Cloud Monitoring, nobody is emailed."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for e in var.alert_emails : can(regex("^[^@\\s]+@[^@\\s]+\\.[a-z]+$", e))])
    error_message = "Every alert_emails entry must be an email address."
  }
}

variable "alert_slack" {
  description = "Slack channel alerts are posted to: channel_name (\"#riffle-alerts\") and auth_token (the Cloud Monitoring Slack app's OAuth token). Null: no Slack channel."
  type = object({
    channel_name = string
    auth_token   = string
  })
  default   = null
  sensitive = true

  validation {
    condition     = var.alert_slack == null ? true : startswith(var.alert_slack.channel_name, "#") && var.alert_slack.auth_token != ""
    error_message = "alert_slack.channel_name must start with # and alert_slack.auth_token must not be empty."
  }
}

variable "alert_pagerduty_service_key" {
  description = "PagerDuty integration key (Events API v2) alerts page. Null or empty: no PagerDuty channel."
  type        = string
  default     = null
  sensitive   = true
}

variable "alert_webhook_url" {
  description = "HTTPS URL alerts are POSTed to as JSON (type webhook_tokenauth: any token goes in the URL, so the URL is sensitive). Null or empty: no webhook."
  type        = string
  default     = null
  sensitive   = true

  validation {
    condition     = var.alert_webhook_url == null ? true : var.alert_webhook_url == "" || startswith(var.alert_webhook_url, "https://")
    error_message = "alert_webhook_url must start with https://."
  }
}

variable "max_delivery_attempts" {
  description = "Pub/Sub delivery attempts before dead letter (topics.json), only quoted in the alert text."
  type        = number
  default     = 5
}

variable "backlog_age_seconds" {
  description = "Alert when a subscription's oldest unacknowledged message is older than this."
  type        = number
  default     = 300
}

variable "intake_p99_seconds" {
  description = "Alert when intake's p99 latency is above this (GitHub's limit is 10 s)."
  type        = number
  default     = 2

  validation {
    condition     = var.intake_p99_seconds > 0 && var.intake_p99_seconds < 10
    error_message = "intake_p99_seconds must be between 0 and GitHub's 10 s."
  }
}

variable "scorer_failed_share" {
  description = "Alert when more than this share of PRs the scorer should rank end unranked by a failure (scoring_failed, invalid_input)."
  type        = number
  default     = 0.05

  validation {
    condition     = var.scorer_failed_share > 0 && var.scorer_failed_share < 1
    error_message = "scorer_failed_share must be between 0 and 1."
  }
}

variable "scorer_p95_seconds" {
  description = "Alert when the scorer's p95 time per ranked PR is above this."
  type        = number
  default     = 5
}
