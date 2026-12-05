resource "google_compute_global_address" "ingress" {
  project    = var.project_id
  name       = "${var.name}-ingress"
  ip_version = "IPV4"
  labels     = var.labels
}

resource "google_compute_security_policy" "edge" {
  project     = var.project_id
  name        = "${var.name}-edge"
  description = "WAF in front of the Riffle load balancer"
  type        = "CLOUD_ARMOR"

  rule {
    priority    = 1000
    action      = "allow"
    description = "GitHub's webhook senders (api.github.com/meta, hooks)"
    match {
      versioned_expr = "SRC_IPS_V1"
      config {
        src_ip_ranges = var.github_hook_ranges
      }
    }
  }

  rule {
    priority    = 1100
    action      = "deny(403)"
    description = "Only GitHub may call /webhook"
    match {
      expr {
        expression = "request.path.startsWith('/webhook')"
      }
    }
  }

  rule {
    priority    = 1500
    action      = "deny(403)"
    description = "SQL injection (OWASP rules)"
    preview     = var.waf_preview
    match {
      expr {
        expression = "evaluatePreconfiguredWaf('sqli-v33-stable', {'sensitivity': 1})"
      }
    }
  }

  rule {
    priority    = 1600
    action      = "deny(403)"
    description = "Cross-site scripting (OWASP rules)"
    preview     = var.waf_preview
    match {
      expr {
        expression = "evaluatePreconfiguredWaf('xss-v33-stable', {'sensitivity': 1})"
      }
    }
  }

  rule {
    priority    = 2000
    action      = "throttle"
    description = "At most ${var.rate_limit_per_minute} requests a minute per IP"
    match {
      versioned_expr = "SRC_IPS_V1"
      config {
        src_ip_ranges = ["*"]
      }
    }
    rate_limit_options {
      conform_action = "allow"
      exceed_action  = "deny(429)"
      enforce_on_key = "IP"
      rate_limit_threshold {
        count        = var.rate_limit_per_minute
        interval_sec = 60
      }
    }
  }

  rule {
    priority    = 2147483647
    action      = "allow"
    description = "Default"
    match {
      versioned_expr = "SRC_IPS_V1"
      config {
        src_ip_ranges = ["*"]
      }
    }
  }
}

# HTTPS, only with a domain. Load-balancer authorization (no dns_authorizations): Google proves control of the
# domain through the load balancer itself once the domain's A record points at the ingress IP, so we need no DNS
# API access. The Gateway uses the map through its networking.gke.io/certmap annotation.
resource "google_certificate_manager_certificate" "public" {
  count       = var.domain == "" ? 0 : 1
  project     = var.project_id
  name        = "${var.name}-public"
  description = "Google-managed certificate for ${var.domain}"
  scope       = "DEFAULT"
  labels      = var.labels

  managed {
    domains = [var.domain]
  }
}

resource "google_certificate_manager_certificate_map" "public" {
  count       = var.domain == "" ? 0 : 1
  project     = var.project_id
  name        = "${var.name}-certmap"
  description = "Certificates of the Riffle Gateway"
  labels      = var.labels
}

resource "google_certificate_manager_certificate_map_entry" "public" {
  count        = var.domain == "" ? 0 : 1
  project      = var.project_id
  name         = "${var.name}-public"
  map          = google_certificate_manager_certificate_map.public[0].name
  hostname     = var.domain
  certificates = [google_certificate_manager_certificate.public[0].id]
  labels       = var.labels
}
