module "kms" {
  source = "../../modules/kms"

  project_id = var.project_id
  region     = var.region
  name       = local.name
  labels     = local.labels

  depends_on = [module.project_services]
}

resource "random_password" "github_webhook_secret" {
  length  = 40
  special = false
}

resource "random_password" "dashboard_session_key" {
  length  = 64
  special = false
}

resource "random_password" "grafana_admin" {
  length  = 32
  special = false
}

module "secrets" {
  source = "../../modules/secrets"

  project_id = var.project_id
  region     = var.region
  name       = local.name
  labels     = local.labels

  secrets = merge({
    "github-app-private-key" = {
      purpose = "GitHub App private key (.pem), downloaded from the App's settings"
      set_by  = "hand"
    }
    "github-app-client-secret" = {
      purpose = "GitHub App OAuth client secret, for dashboard sign-in"
      set_by  = "hand"
    }
    "github-webhook-secret" = {
      purpose = "Signs every webhook; intake checks X-Hub-Signature-256 with it"
      set_by  = "terraform"
    }
    "dashboard-session-key" = {
      purpose = "Signs the dashboard's session cookies"
      set_by  = "terraform"
    }
    "redis-auth" = {
      purpose = "Memorystore AUTH string"
      set_by  = "terraform"
    }
    "grafana-admin" = {
      purpose = "Grafana admin password (user admin)"
      set_by  = "terraform"
    }
    "llm-api-key" = {
      purpose = "LLM API key for the optional explainer (Anthropic or OpenAI-compatible); any value if unused"
      set_by  = "hand"
    }
    "gonka-private-key" = {
      purpose = "Riffle's Gonka account key, for the pr-miner's hosted LLM when an account opts in to external enrichment; leave without a version to keep hosted enrichment off"
      set_by  = "hand"
    }
    "gonka-address" = {
      purpose = "Riffle's Gonka account address (gonka1...), with gonka-private-key"
      set_by  = "hand"
    }
    "sentry-dsn" = {
      purpose = "Optional error tracking DSN (Sentry or self-hosted GlitchTip); leave without a version to keep it off"
      set_by  = "hand"
    }
    }, var.iap_enabled ? {
    "iap-oauth-client-secret" = {
      purpose = "Secret of the hand-made OAuth client IAP uses for the admin tools"
      set_by  = "terraform"
    }
  } : {})

  values = merge({
    "github-webhook-secret" = random_password.github_webhook_secret.result
    "dashboard-session-key" = random_password.dashboard_session_key.result
    "redis-auth"            = module.redis.auth_string
    "grafana-admin"         = random_password.grafana_admin.result
  }, var.iap_enabled ? { "iap-oauth-client-secret" = var.iap_oauth_client_secret } : {})

  depends_on = [module.project_services]
}
