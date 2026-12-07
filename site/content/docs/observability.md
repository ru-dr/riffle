Every metric is prefixed `riffle_`, and those about pull requests carry a
`tenant` label. Every log line is structured JSON and carries `delivery_id`,
which traces one pull request across every service.

Grafana, Loki, Tempo and Alloy run in the cluster
(`kubectl -n observability port-forward svc/grafana 3000:80`). Two dashboards
are provisioned: **Riffle: live path** (intake, scorer, queues, score log
writer) and a logs dashboard. Alerts go to Cloud Monitoring.

## Metrics

| Metric | Meaning | Watch for |
| --- | --- | --- |
| `riffle_intake_latency_seconds` | Webhook received to answer returned | Anything near GitHub's 10 s budget |
| `riffle_intake_events_total` | Deliveries by event and result | A rise in rejected or failed deliveries |
| `riffle_pr_miner_messages_total`, `riffle_pr_miner_latency_seconds` | PR events mined, by result, and how long they took | Failures, or mining slower than events arrive |
| `riffle_scorer_messages_total` | Pull requests handled, by tenant and result | The ranked share falling: unranked results rising |
| `riffle_scorer_latency_seconds` | Time to score one message | Sustained growth: the queue is backing up |
| `riffle_scorer_model_info` | The model version in service | A version you did not expect |
| `riffle_scorer_fair_share_deferred_total`, `riffle_pr_miner_fair_share_deferred_total` | Messages deferred because one tenant was over its share | One tenant constantly deferred |
| `riffle_scorer_explanations_total` | SHAP reasons written after a score, by result | Failures: reasons are missing, ranks are not affected |
| `riffle_score_log_rows_total`, `riffle_score_log_write_failures_total`, `riffle_score_log_dropped_total` | The encrypted score log | Failures or dropped rows |
| `riffle_outcome_labeler_events_total` | Outcome events labelled, by result | Failures: labels arrive late |
| `riffle_app_github_messages_total`, `riffle_app_github_comments_total`, `riffle_app_github_rate_limited_total` | Score results handled (including those skipped in shadow or off mode), comment outcomes, and GitHub rate limits hit | Rate limits: checks wait for GitHub's reset |
| `riffle_explainer_requests_total` | "Ask AI" requests, by result | Rising `no_summary`: the LLM is slow or failing |

Each queue's backlog, oldest unacknowledged message and dead-letter count
come from Pub/Sub and are on the live path dashboard. KEDA scales the
workers on the same backlog.

## Following one pull request

Filter every service's logs on one delivery ID to see its whole journey. In
Grafana (Explore, Loki):

```text
{namespace=~"riffle-.*"} | delivery_id="<id>"
```

The dashboard's PR page shows the same lines as "Activity".

## Model health

The daily `model-health` job writes each repository's drift, live skill and
calibration to the database; the dashboard's Repositories page shows them
for each repository. The global model's drift, pooled over every tenant, is
kept in `global_model_health` and can start a retrain of the global model
(ADR 0047). See [Model lifecycle](/docs/architecture/model-lifecycle).

## Health signals

| Signal | Healthy | Meaning when it is not |
| --- | --- | --- |
| Intake latency, p99 | well under 10 s | GitHub marks deliveries failed; redeliver them |
| Ranked share | most pull requests ranked | Check `unranked_reason`: often no model is registered yet |
| Messages in dead letter | none | A message failed five times; look up its delivery ID |
| Live skill per repository | close to validation skill | Drift; a repository's own model is rolled back automatically |
