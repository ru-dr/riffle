output "ingress_ip" {
  description = "The public IP of the load balancer: GitHub's webhook URL is http(s)://<this IP or a name for it>/webhook."
  value       = google_compute_global_address.ingress.address
}

output "ingress_ip_name" {
  description = "Name of the IP, which the Gateway asks for in spec.addresses."
  value       = google_compute_global_address.ingress.name
}

output "security_policy_name" {
  description = "Cloud Armor policy name, attached to the backends with a GCPBackendPolicy."
  value       = google_compute_security_policy.edge.name
}

output "certificate_map" {
  description = "Certificate map name for the Gateway's networking.gke.io/certmap annotation (CERTMAP_NAME in config.env); empty without a domain."
  value       = var.domain == "" ? "" : google_certificate_manager_certificate_map.public[0].name
}

output "public_url" {
  description = "Base URL of the load balancer: https://<domain> with a domain, else http://<ingress IP>."
  value       = var.domain == "" ? "http://${google_compute_global_address.ingress.address}" : "https://${var.domain}"
}
