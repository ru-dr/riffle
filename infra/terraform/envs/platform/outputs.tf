output "egress_ip" {
  description = "The one IP all outbound traffic (GitHub API, check runs) leaves from."
  value       = module.network.egress_ip
}

output "network_name" {
  description = "VPC name."
  value       = module.network.network_name
}

output "cluster_name" {
  description = "GKE cluster name."
  value       = module.cluster.name
}

output "cluster_dns_endpoint" {
  description = "Control plane DNS endpoint, for kubectl via gcloud --dns-endpoint."
  value       = module.cluster.dns_endpoint
}

output "db_connection_name" {
  description = "Cloud SQL connection name (project:region:instance), for the connector in each pod."
  value       = module.database.connection_name
}

output "redis_host" {
  description = "Redis private IP (port 6378, TLS)."
  value       = module.redis.host
}

output "buckets" {
  description = "Bucket name per purpose."
  value       = module.storage.names
}

output "tenant_kek_id" {
  description = "KMS key that wraps every tenant's data key."
  value       = module.kms.tenant_kek_id
}

output "secrets" {
  description = "Secret Manager id per secret."
  value       = module.secrets.ids
}

output "secrets_to_fill_by_hand" {
  description = "Add a value to each after the first apply: gcloud secrets versions add <id> --data-file=<file>."
  value       = module.secrets.set_by_hand
}

output "pubsub_topics" {
  description = "Pub/Sub topic name per topics.json name."
  value       = module.pubsub.topics
}

output "pubsub_dead_letter_subscriptions" {
  description = "Where failed messages wait, per topic."
  value       = module.pubsub.dead_letter_subscriptions
}

output "service_accounts" {
  description = "Google service account email per service; each Kubernetes service account is annotated with its own."
  value       = module.identity.emails
}

output "image_registry" {
  description = "Image prefix for every service: <this>/<service>:<tag>."
  value       = module.artifact_registry.url
}

output "github_actions" {
  description = "Values for google-github-actions/auth (repository variables; none is secret)."
  value = {
    workload_identity_provider = module.github_ci.workload_identity_provider
    ci_images_service_account  = module.github_ci.ci_images_email
    ci_terraform_account       = module.github_ci.ci_terraform_email
  }
}

output "ingress_ip" {
  description = "Public IP of the load balancer. With a domain, point its A record here."
  value       = module.edge.ingress_ip
}

output "certificate_map" {
  description = "Certificate map for the Gateway (CERTMAP_NAME in infra/config.env); empty without a domain."
  value       = module.edge.certificate_map
}

output "public_url" {
  description = "Base URL of Riffle: https://<domain>, or http://<ingress_ip> without one. Webhook URL: <this>/webhook; APP_BASE_URL: <this>/app."
  value       = module.edge.public_url
}

output "pubsub_subscriptions" {
  description = "Pub/Sub subscription name per topics.json name."
  value       = module.pubsub.subscriptions
}

output "redis_port" {
  description = "Redis TLS port."
  value       = module.redis.port
}

output "redis_ca_cert" {
  description = "CA certificate clients use to check Redis's TLS certificate (not secret)."
  value       = module.redis.server_ca_cert
}

output "region" {
  description = "Region of the platform."
  value       = var.region
}

output "project_id" {
  description = "GCP project of the platform."
  value       = var.project_id
}

output "alert_policies" {
  description = "Cloud Monitoring alert policies."
  value       = module.monitoring.alert_policies
}

output "iap_enabled" {
  description = "Admin tools behind IAP; envs/bootstrap then serves Argo CD under /argocd."
  value       = var.iap_enabled
}
