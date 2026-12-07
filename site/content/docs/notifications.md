Riffle tells people about two different things, through two different
routes:

- **Pull requests** are shown where reviewers already look: one check run on
  GitHub (and, if an owner turns it on, one comment with the band) and the
  ranked queue on the dashboard. Riffle sends no chat message, email or
  digest about a pull request.
- **The installation's own health** goes to whoever runs it, as Google Cloud
  Monitoring alerts: email, Slack, PagerDuty or a webhook.

## Pull requests

| Where | What it shows | Set up by |
| --- | --- | --- |
| GitHub check run named **Riffle** | The PR's band, or why it is unranked. Always neutral, so it never blocks a merge | `services/app-github`; see [GitHub App](/docs/integrations/github) |
| GitHub comment (off by default) | The PR's band, when it was updated, and a link to the dashboard; edited in place | `services/app-github`, turned on in Settings, On GitHub; see [Pull request output](/docs/configuration/pull-request-output) |
| The dashboard | The ranked queue, updated live as PRs are scored or closed, and each PR's score, reasons and history | `services/app`; see [Dashboard](/docs/architecture/dashboard) |

Only the band reaches GitHub; the score, the probabilities and the reasons
stay on the dashboard (ADR 0020). A model health warning (drift, live skill)
is shown on the dashboard's Repositories page, which is the only value
`monitoring.drift.notify` allows besides `none`.

### Not built: Slack and digests

`org_config` has a `notifications` block, marked `x-riffle-phase: later`:

| Key | Default | Meaning |
| --- | --- | --- |
| `notifications.slack_webhook_secret_ref` | `null` | Secret reference for a Slack webhook, never the value |
| `notifications.digest` | `off` | `off`, `daily` or `weekly` |

No service reads either key, so setting them changes nothing today.

## Operator alerts

Terraform's `infra/terraform/modules/monitoring` creates an uptime check on
intake and the alert policies below in Cloud Monitoring. Cloud Monitoring
evaluates them over Managed Prometheus (the services' `riffle_*` metrics) and
over Pub/Sub's own metrics, so there is no Alertmanager to run. Each alert's
text says what it means and where to look first.

| Alert | Fires when | Severity |
| --- | --- | --- |
| intake unreachable | The uptime check of intake's `/healthz` through the load balancer fails for 2 minutes | Critical |
| messages in dead letter | A `*-dead-letter-hold` subscription holds a message for 5 minutes | Error |
| queue falling behind | A subscription's oldest unacknowledged message is older than `backlog_age_seconds` (300) for 5 minutes | Warning |
| intake slow | intake's p99 latency is above `intake_p99_seconds` (2) for 10 minutes; GitHub gives up at 10 s | Warning |
| intake cannot publish | intake answered GitHub 503 (`publish_failed`), for 5 minutes | Error |
| scorer has no model | PRs are stored unranked with `model_unavailable`, for 10 minutes | Error |
| scorer failing PRs | More than `scorer_failed_share` (5%) of PRs end `scoring_failed` or `invalid_input`, for 15 minutes | Error |
| scorer cannot store or publish | Messages are redelivered because Postgres or Pub/Sub failed, for 10 minutes | Error |
| score log rows dropped | `riffle_score_log_dropped_total` rose. Scores were not affected | Warning |
| scorer slow | The scorer's p95 time per ranked PR is above `scorer_p95_seconds` (5) for 15 minutes | Warning |
| score log files not written | The score-log writer failed to write files for 15 minutes (tenant key, KMS or bucket) | Warning |

The numbers in brackets are the module's defaults. The intake and scorer
alerts read the services' own metrics, so they wait until those services run
and are scraped. There are no alerts yet for pr-miner, the outcome labeller,
app-github, the dashboard or the explainer; their metrics are on the Grafana
dashboards described in [Observability](/docs/operations/observability).

## Channels

Every alert goes to every channel that is set. With none set, alerts still
open in the Cloud Monitoring console, and nobody is told. Set them in
`infra/terraform/envs/platform` and apply:

| Channel | Variable | Before you set it |
| --- | --- | --- |
| Email | `alert_emails = ["oncall@example.com"]` | Nothing. The setup wizard asks for these addresses |
| Slack | `alert_slack = { channel_name = "#riffle-alerts", auth_token = "xoxb-..." }` | Install the Google Cloud Monitoring app in the Slack workspace and invite it to the channel; the token is that app's OAuth token |
| PagerDuty | `alert_pagerduty_service_key = "<integration key>"` | Add an Events API v2 integration to the PagerDuty service |
| Webhook | `alert_webhook_url = "https://..."` | An HTTPS endpoint. Cloud Monitoring POSTs the incident as JSON; put any token in the URL |

Each channel is created only when its variable is set. The last three are
secrets: export them as `TF_VAR_alert_slack`,
`TF_VAR_alert_pagerduty_service_key` and `TF_VAR_alert_webhook_url` instead
of writing them in `terraform.tfvars`. They are stored in the Terraform state
bucket.

> Slack, PagerDuty and webhook channels are on `main` only. The `dev` branch's
> monitoring module still has email alone.

## Quiet hours and availability

Riffle has no quiet hours, schedules or routing of its own: every alert goes
to every channel, at any time. Use the receiving tool for that, for example
PagerDuty's schedules or Slack's notification settings. An incident closes by
itself once its condition clears, after 30 minutes for most alerts and 60
for the dead-letter and dropped-rows alerts.

Alerts cover the operator's view only. If notifications are down, ranking is
not affected: the check run and the dashboard do not depend on them.

The full module is `infra/terraform/modules/monitoring/main.tf`; the
operator's steps are in `infra/README.md`, "Alerts and paging".
