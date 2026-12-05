variable "project_id" {
  description = "GCP project the platform runs in (must exist, with billing)."
  type        = string
}

variable "region" {
  description = "Region for everything regional, e.g. us-central1."
  type        = string
}

variable "environment" {
  description = "Environment name (staging or prod); resources are named riffle-<environment>-*."
  type        = string

  validation {
    condition     = contains(["staging", "prod"], var.environment)
    error_message = "environment must be staging or prod."
  }
}

variable "subnet_cidr" {
  description = "Node addresses."
  type        = string
  default     = "10.10.0.0/20"
}

variable "pods_cidr" {
  description = "Pod addresses (GKE secondary range)."
  type        = string
  default     = "10.20.0.0/16"
}

variable "services_cidr" {
  description = "Kubernetes service addresses (GKE secondary range)."
  type        = string
  default     = "10.30.0.0/20"
}

variable "private_services_cidr" {
  description = "Cloud SQL and Memorystore private addresses."
  type        = string
  default     = "10.40.0.0/16"
}

variable "cluster_release_channel" {
  description = "GKE release channel."
  type        = string
  default     = "REGULAR"
}

variable "cluster_deletion_protection" {
  description = "Refuse terraform destroy on the cluster. Recommended on in prod."
  type        = bool
  default     = false
}

variable "db_tier" {
  description = "Cloud SQL machine type. db-custom-1-3840 = 1 vCPU, 3.75 GB."
  type        = string
  default     = "db-custom-1-3840"
}

variable "db_availability_type" {
  description = "ZONAL (cheaper) or REGIONAL (standby in a second zone, for prod)."
  type        = string
  default     = "ZONAL"
}

variable "db_deletion_protection" {
  description = "Refuse deleting the database. Recommended on in prod."
  type        = bool
  default     = false
}

variable "db_people" {
  description = "Team members who may log in to Postgres with their Google account (no password), keyed by a short name. Example: { you = { email = \"you@example.com\", database_roles = [] } }. Keep cloudsqlsuperuser for emergencies: it ignores tenant isolation."
  type = map(object({
    email          = string
    database_roles = list(string)
  }))
  default = {}
}

variable "redis_tier" {
  description = "BASIC (one node) or STANDARD_HA (replica in a second zone, for prod)."
  type        = string
  default     = "BASIC"
}

variable "redis_memory_size_gb" {
  description = "Redis memory in GB."
  type        = number
  default     = 1
}

variable "redis_deletion_protection" {
  description = "Refuse deleting Redis. Recommended on in prod."
  type        = bool
  default     = false
}

variable "storage_force_destroy" {
  description = "Let terraform destroy delete buckets that still hold objects. Off in prod."
  type        = bool
  default     = true
}

variable "log_retention_days" {
  description = "Days Loki keeps logs (the logs bucket deletes them one day later as a backstop)."
  type        = number
  default     = 30
}

variable "trace_retention_days" {
  description = "Days Tempo keeps traces (the traces bucket deletes them one day later as a backstop)."
  type        = number
  default     = 14
}

variable "github_repository" {
  description = "The only GitHub repository (owner/name) whose Actions runs are trusted."
  type        = string
}

variable "terraform_deploy_ref" {
  description = "The only git ref whose Actions runs may plan and apply Terraform."
  type        = string
  default     = "refs/heads/main"
}

variable "github_hook_ranges" {
  description = "GitHub's webhook sender ranges, from the hooks list of https://api.github.com/meta Compare before each apply."
  type        = list(string)
  default = [
    "9.234.106.48/28",
    "9.234.98.160/28",
    "9.234.98.176/28",
    "192.30.252.0/22",
    "185.199.108.0/22",
    "140.82.112.0/20",
    "143.55.64.0/20",
    "2a0a:a440::/29",
    "2606:50c0::/32",
  ]
}

variable "edge_rate_limit_per_minute" {
  description = "Requests a minute one IP may send through the load balancer (GitHub's IPs are not limited)."
  type        = number
  default     = 300
}

variable "edge_waf_preview" {
  description = "Log-only mode for the SQL injection and XSS rules until their logs show no false positives."
  type        = bool
  default     = true
}

variable "domain" {
  description = "Public domain of Riffle (e.g. riffle.example.com). Empty: HTTP only on the ingress IP. Set: a Google-managed certificate for HTTPS; point the domain's A record at output ingress_ip."
  type        = string
  default     = ""
}

variable "alert_emails" {
  description = "Addresses alerts are emailed to. Empty: alerts only show in Cloud Monitoring."
  type        = list(string)
  default     = []
}

variable "alert_slack" {
  description = "Slack channel alerts are posted to ({ channel_name = \"#riffle-alerts\", auth_token = \"xoxb-...\" }). Null: no Slack. Pass with TF_VAR_alert_slack."
  type = object({
    channel_name = string
    auth_token   = string
  })
  default   = null
  sensitive = true
}

variable "alert_pagerduty_service_key" {
  description = "PagerDuty Events API v2 integration key alerts page. Null: no paging. Pass with TF_VAR_alert_pagerduty_service_key."
  type        = string
  default     = null
  sensitive   = true
}

variable "alert_webhook_url" {
  description = "HTTPS URL alerts are POSTed to (token in the URL). Null: no webhook. Pass with TF_VAR_alert_webhook_url."
  type        = string
  default     = null
  sensitive   = true
}

variable "team_members" {
  description = "People who may run and debug the platform (module team-access): user:<email> or group:<email>."
  type        = list(string)
  default     = []
}

variable "state_bucket" {
  description = "The Terraform state bucket (created by hand); team members may read it."
  type        = string
}

variable "iap_enabled" {
  description = "Put Grafana (/grafana) and Argo CD (/argocd) behind Identity-Aware Proxy on the load balancer. Needs HTTPS and a hand-made OAuth client (infra/README.md, Admin tools behind IAP)."
  type        = bool
  default     = false
}

variable "iap_members" {
  description = "Who may pass IAP, e.g. [\"user:a@example.com\", \"group:ops@example.com\"]. Granted roles/iap.httpsResourceAccessor on the project."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for m in var.iap_members : can(regex("^(user|group|serviceAccount|domain):", m))])
    error_message = "Every iap_members entry must start with user:, group:, serviceAccount: or domain:."
  }
}

variable "iap_oauth_client_id" {
  description = "Client ID of the OAuth client created by hand in the console (APIs & Services > Credentials). Also IAP_OAUTH_CLIENT_ID in infra/config.env."
  type        = string
  default     = ""
  sensitive   = true
}

variable "iap_oauth_client_secret" {
  description = "Secret of that OAuth client; stored in Secret Manager as <name>-iap-oauth-client-secret."
  type        = string
  default     = ""
  sensitive   = true
}
