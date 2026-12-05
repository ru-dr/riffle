# intake

Webhook front door (Go). It verifies a GitHub delivery's signature, dedupes it by delivery ID in
Redis, maps it to `PrEvent`, `OutcomeEvent` or `InstallationEvent` messages and publishes them to
Pub/Sub, answering within GitHub's 10 seconds. The same delivery is never published twice; if Redis
is down it publishes anyway (fail open), since the scorer is also idempotent on `delivery_id`.

## Run locally

```bash
cd services/intake
export WEBHOOK_SECRET=change-me
export PUBSUB_PROJECT_ID=example-project
export PUBSUB_EMULATOR_HOST=localhost:8085   # or use Application Default Credentials
export TOPIC_PR_EVENTS=riffle-pr-events
export TOPIC_INSTALLATION_EVENTS=riffle-installation-events
export TOPIC_OUTCOME_EVENTS=riffle-outcome-events
go run ./cmd/intake      # webhooks on :8080 (POST /webhook, /healthz, /readyz), metrics on :9090
```

Send a signed test delivery:

```bash
BODY=fixtures/webhooks/pull_request.opened.json   # from the repo root
SIG="sha256=$(openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" < "$BODY" | sed 's/^.* //')"
curl -s -X POST localhost:8080/webhook -H "X-GitHub-Event: pull_request" \
  -H "X-GitHub-Delivery: test-$(date +%s)" -H "X-Hub-Signature-256: $SIG" --data-binary @"$BODY"
```

## Test

```bash
cd services/intake && go test -race ./...
```

Uses in-memory Redis (miniredis) and Pub/Sub (pstest); messages are checked against `contracts/`.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `WEBHOOK_SECRET` | required | GitHub App webhook secret |
| `PUBSUB_PROJECT_ID` | required | GCP project holding the topics, e.g. `example-project` |
| `TOPIC_PR_EVENTS` | required | Topic for `PrEvent`, e.g. `riffle-pr-events` |
| `TOPIC_INSTALLATION_EVENTS` | required | Topic for `InstallationEvent` |
| `TOPIC_OUTCOME_EVENTS` | required | Topic for `OutcomeEvent` |
| `REDIS_ADDR` | `REDIS_HOST:REDIS_PORT` | Redis address; overrides host and port |
| `REDIS_HOST` | `localhost` | Redis host |
| `REDIS_PORT` | `6379` | Redis port |
| `REDIS_AUTH` | empty | Redis AUTH string |
| `REDIS_CA_CERT` | empty | PEM CA; when set, Redis is reached over TLS |
| `INTAKE_ADDR` | `:8080` | Webhook listen address |
| `METRICS_ADDR` | `:9090` | Prometheus `/metrics` listen address |
| `INTAKE_DEADLINE` | `8s` | Per-request deadline; must be below 10 s |
| `DEDUPE_PENDING_TTL` | `5m` | How long an in-flight claim blocks a redelivery |
| `DEDUPE_DONE_TTL` | `72h` | How long a published delivery is remembered |
| `PUBSUB_EMULATOR_HOST` | unset | Use the Pub/Sub emulator instead of GCP |
| `SENTRY_DSN` | unset | Optional error tracking (Sentry or self-hosted GlitchTip); off unless set. Sends only the error and its stack: no request bodies, local variables, breadcrumbs or PR content |
| `SENTRY_ENVIRONMENT` | unset | Environment reported with errors (the chart sets `staging` or `prod`) |
| `RIFFLE_RELEASE` | unset (`IMAGE_TAG` if set) | Release reported with errors; the chart sets it to the image tag |
