# explainer

Optional, off by default. On a dashboard "Ask AI" click, `POST /explain` reads the reasons the scorer stored for a
score, optionally the PR's title and a capped, redacted diff, and asks an LLM for a short summary and review
checklist, saved to `explanations.llm_*`. It is never on the scoring path: a failure only means no summary, and a
summary that cites a number not in its input, or gives a verdict on the PR ("safe to merge", "low risk", "harmless",
"approve"), is not stored. The prompt gives the PR's band (`score_results.rank_band`), and the summary opens with it. Requests are refused unless the installation opted in
(`tenants.ai_review`).

## Run locally

```bash
pip install -r services/explainer/requirements.txt
cd services/explainer
export LLM_ENABLED=true ANTHROPIC_API_KEY=your-key
export DB_HOST=127.0.0.1 DB_USER=riffle_app DB_NAME=riffle DB_PASSWORD=secret
python -m explainer           # POST /explain, /healthz, /readyz on :8080; metrics on :9090

curl -XPOST localhost:8080/explain -d '{"tenant_id": "12345", "delivery_id": "d-1", "regenerate": false}'

docker build -t riffle-explainer .    # image
```

Any OpenAI-compatible API (a hosted gateway or a local server such as Ollama) works instead of Anthropic:
`LLM_PROVIDER=openai_compatible LLM_BASE_URL=http://localhost:11434/v1 LLM_MODEL=<a model it serves>`.

## An account's own endpoint

An account that chose its own OpenAI-compatible endpoint in Settings > AI enrichment (org_rules
`model.enrichment`, `llm_provider: own`) gets its Ask AI summaries from that endpoint and model, with its key from
`tenant_secrets` decrypted with KMS per request (the explainer's service account may decrypt the tenant KEK). Other
accounts use the model set below. When an account chose its own endpoint but it cannot be used (no key stored, KMS
refused), there is no summary: its diffs never go to another model instead. The deployment must still have the
explainer turned on (`LLM_ENABLED=true` and a model below).

## Test

```bash
cd services/explainer && pip install -r requirements.txt -r requirements-dev.txt && python -m pytest tests -q
```

No API key or network needed. Set `EXPLAINER_TEST_DATABASE_URL` (an empty Postgres, as an admin) to also run the
Postgres tests against the migrations.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `LLM_ENABLED` | `false` | `true` to call an LLM at all; otherwise `POST /explain` answers 503 |
| `LLM_PROVIDER` | `anthropic` | `anthropic` or `openai_compatible` |
| `ANTHROPIC_API_KEY` | unset | Required for `anthropic` |
| `LLM_MODEL` | `claude-sonnet-5-5` (`anthropic`), `zai-org/GLM-5.3-Flash` (`openai_compatible`) | First model tried |
| `LLM_BASE_URL` | unset | Required for `openai_compatible`: the API root (`{LLM_BASE_URL}/chat/completions`) |
| `LLM_API_KEY` | unset | `openai_compatible` bearer token; empty sends no Authorization header |
| `LLM_FALLBACK_MODELS` | unset | `openai_compatible`: comma-separated models tried after `LLM_MODEL` |
| `LLM_TIMEOUT_SECONDS` | `30` | Per request (per model tried) |
| `LLM_MAX_CALLS_PER_HOUR` | `60` | LLM calls per installation per hour, per process |
| `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` | unset | For the PR's title and diff; without them only the reasons are sent |
| `DB_HOST` | `127.0.0.1` | Postgres host |
| `DB_PORT` | `5432` | Postgres port |
| `DB_USER`, `DB_NAME` | none (required when enabled) | Postgres login (a `riffle_app` member) and database |
| `DB_PASSWORD` | unset | Postgres password (unset for IAM or proxy logins) |
| `DB_SSLMODE` | `disable` | libpq `sslmode` |
| `PUBSUB_PROJECT_ID`, `SUBSCRIPTION_EXPLAINER_SCORE_RESULTS` | unset | If both are set, that subscription is drained (acknowledged unread) |
| `HEALTH_PORT` | `8080` | `POST /explain` and the probes |
| `METRICS_PORT` | `9090` | Prometheus metrics |
| `LOG_LEVEL` | `INFO` | JSON logs on stdout |
| `SENTRY_DSN` | unset | Optional error tracking (Sentry or self-hosted GlitchTip); off unless set. Sends only the error and its stack: no request bodies, local variables, breadcrumbs or PR content |
| `SENTRY_ENVIRONMENT` | unset | Environment reported with errors (the chart sets `staging` or `prod`) |
| `RIFFLE_RELEASE` | unset (`IMAGE_TAG` if set) | Release reported with errors; the chart sets it to the image tag |

In the cluster the provider's key lives in Secret Manager as `riffle-<env>-llm-api-key`; that one secret is mapped to
both `ANTHROPIC_API_KEY` and `LLM_API_KEY`.
