module "monitoring" {
  source = "../../modules/monitoring"

  project_id                  = var.project_id
  name                        = local.name
  ingress_ip                  = module.edge.ingress_ip
  alert_emails                = var.alert_emails
  alert_slack                 = var.alert_slack
  alert_pagerduty_service_key = var.alert_pagerduty_service_key
  alert_webhook_url           = var.alert_webhook_url
  max_delivery_attempts       = jsondecode(file("${path.module}/../../../pubsub/topics.json")).dead_letter.max_delivery_attempts

  depends_on = [module.project_services]
}
