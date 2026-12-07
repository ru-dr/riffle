# explainer (Python)

The optional AI summary of a score's reasons (ADR 0034), **written only when someone asks for it**
(ADR 0038). **Off by default.**

The summary gives no verdict on the PR: an answer that calls it "safe to merge", "low risk", "harmless" or says
"approve" is not stored. The prompt gives the PR's band (`score_results.rank_band`), and the summary opens with it.

The reasons themselves are not made here: the scorer writes each ranked score's top SHAP reasons,
in plain words, to the `explanations` table right after the score is out
(`services/scorer/scorer/explain.py`). The dashboard shows them whether or not this service runs.
For installations that opted in, the PR page shows an "Ask AI" button; a click calls this service,
which writes a 3-4 sentence summary of how the PR's rank was built and a short review checklist.
When the score has an attribution (ADR 0035), the prompt also holds it: the starting point, the
group totals, the top 12 inputs and the rest, in points (rank x 100).

```
dashboard "Ask AI" ─► POST /explain ─┬─ tenants.ai_review (opted in?)        Postgres, row-level security
  (server action,                    ├─ explanations (the scorer's reasons; a stored summary is returned as is)
   session + canSee)                 ├─ GitHub: PR title + diff (App token, capped, redacted)
                                     ├─ the LLM (Claude, or an OpenAI-compatible API)
                                     └─ explanations.llm_summary, llm_checklist, llm_model, llm_at
```

Invariants:
- **Never on the scoring path.** The scorer never calls or waits for this service. A failure here
  means a missing AI summary, nothing more.
- **Nothing is sent unless a person asks.** No LLM call happens per score: only a click on "Ask AI"
  or "Regenerate" on the PR page.
- **Nothing leaves the installation by default.** Three switches, all off by default: the pod
  (replicas), `LLM_ENABLED=true` with a provider configured, and the installation's own opt-in,
  `tenants.ai_review` (default false), which now only shows the button. Until the config compiler
  reads `org_config`, that column is the installation's `llm.provider: hosted` with `send: diff_hunks`.
- **Only the dashboard sees it** (ADR 0020): never posted to GitHub.
- **ADR 0020's narration rules:** the prompt holds only the reasons, the attribution and the PR's facts and asks
  only for a rephrasing; every number in the answer must appear in that input, or nothing is
  stored; a timeout, refusal or cut-off answer stores nothing. A stored summary is returned as is
  on the next ask; only `regenerate: true` replaces it.
- **What of the PR is sent:** its title, file list with +/- counts, and patches up to 12,000
  characters. Files matching `org_config`'s default `llm.excluded_paths` (`**/.env*`, `**/*.pem`,
  `**/*.key`, `**/*secret*`) are left out whole, and lines that look like secrets (private keys,
  GitHub and cloud tokens, `password=`/`token=`/`api_key=` assignments) are redacted. If GitHub
  cannot be read, only the reasons are sent.

## An account's own endpoint

An account that chose its own OpenAI-compatible endpoint in Settings > AI enrichment (org_rules
`model.enrichment`, `llm_provider: own`) gets its Ask AI summaries from that endpoint and model, with its key from
`tenant_secrets` decrypted with KMS per request (the explainer's service account may decrypt the tenant KEK). Other
accounts use the model set below. When an account chose its own endpoint but it cannot be used (no key stored, KMS
refused), there is no summary: its diffs never go to another model instead. The deployment must still have the
explainer turned on (`LLM_ENABLED=true` and a model below).

## `POST /explain`

On the service port (8080, with `/healthz` and `/readyz`), inside the cluster only: the network
policy `allow-dashboard-to-explainer` lets only `app-dashboard` in. There is no other
authentication; the dashboard checks the user's session and access before it calls.

```
POST /explain
{"tenant_id": "48213", "delivery_id": "8f2c...", "regenerate": false}
```

`tenant_id` is the installation id (digits), `delivery_id` the score's, `regenerate` optional
(default false). Synchronous: the answer comes when the LLM has answered, up to
`LLM_TIMEOUT_SECONDS` per model tried plus GitHub. A caller that gives up early loses nothing: the
summary is still stored, and asking again returns it. Two asks for the same score at once make one
LLM call (the second waits for the first, per pod).

| Case | Status | Body |
| --- | --- | --- |
| A summary was already stored, `regenerate` false | 200 | the summary, `"cached": true`; no LLM call, not counted |
| Written now | 200 | the summary, `"cached": false` |
| Body is not the JSON above | 400 | `{"error": "bad_request", ...}` |
| Installation not opted in (`tenants.ai_review` false or no row) | 403 | `not_opted_in` |
| No explanation row for that delivery in that installation | 404 | `no_reasons` |
| Over `LLM_MAX_CALLS_PER_HOUR` for the installation (per pod) | 429 | `rate_limited` |
| Postgres down | 500 | `error` |
| The LLM times out, refuses, errs, or uses a number not in its input | 502 | `no_summary`; nothing stored |
| `LLM_ENABLED` not `true`, or the provider not configured | 503 | `disabled`; nothing read or sent |

A summary is `{"delivery_id", "summary", "checklist": [...], "model", "at" (ISO time), "cached"}`;
an error is `{"error": "<case>", "message": "<one sentence for the page>"}`.

`score-results`: the `explainer-score-results` subscription still exists (Terraform). When
`SUBSCRIPTION_EXPLAINER_SCORE_RESULTS` and `PUBSUB_PROJECT_ID` are set (from
`riffle-platform-settings`), the service acknowledges each message unread, so the subscription
keeps no backlog; without them it serves HTTP only. Removing the subscription is left for later
(ADR 0038).

## Settings

| Variable | Default | |
| --- | --- | --- |
| `LLM_ENABLED` | `false` | `true` to call an LLM at all |
| `LLM_PROVIDER` | `anthropic` | `anthropic` (Claude) or `openai_compatible` (any chat completions API; see [Free models for testing](#free-models-for-testing)) |
| `ANTHROPIC_API_KEY` | | `anthropic` only. From `explainer-secrets` (Secret Manager `riffle-staging-anthropic-api-key`) |
| `LLM_MODEL` | `claude-sonnet-5-5` | `anthropic`: any Messages API model id; refusals fall back server-side (`fallbacks: "default"`). `openai_compatible`: the first model tried (default `zai-org/GLM-5.3-Flash`) |
| `LLM_BASE_URL` | | `openai_compatible` only, required: the API root; the service POSTs to `{LLM_BASE_URL}/chat/completions` |
| `LLM_API_KEY` | | `openai_compatible` only. Sent as `Authorization: Bearer`; empty sends no header (keyless gateways). From `explainer-secrets` (Secret Manager `riffle-staging-llm-api-key`) |
| `LLM_FALLBACK_MODELS` | | `openai_compatible` only. Comma-separated models tried in order after `LLM_MODEL` |
| `LLM_TIMEOUT_SECONDS` | `30` | Per request; `anthropic`: one retry by the SDK; `openai_compatible`: per model tried |
| `LLM_MAX_CALLS_PER_HOUR` | `60` | Per installation per pod (`org_config` `llm.max_calls_per_hour` default) |
| `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` | | For the PR's title and diff; without them only the reasons are sent |
| `SUBSCRIPTION_EXPLAINER_SCORE_RESULTS`, `PUBSUB_PROJECT_ID` | | Optional, from `riffle-platform-settings`: score-results is acknowledged unread when both are set |
| `HEALTH_PORT`, `METRICS_PORT` | `8080`, `9090` | `POST /explain` and the probes; metrics |
| `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_NAME` | | Cloud SQL Proxy sidecar, IAM login (a `riffle_app` member) |

Metrics on 9090: `riffle_explainer_requests_total{result}` and `riffle_explainer_latency_seconds{result}`
for `POST /explain` (result: `cached`, `summarised`, `bad_request`, `not_opted_in`, `no_reasons`,
`rate_limited`, `error`, `no_summary`, `disabled`); `riffle_explainer_messages_total{result="ignored"}`
for score-results messages acknowledged unread.

## Turning it on (staging)

1. Add the key: `gcloud secrets versions add riffle-staging-anthropic-api-key --data-file=-`
   (the secret container comes from Terraform, `07-keys-and-secrets.tf`).
2. Apply Terraform for the `explainer-score-results` subscription and the explainer's identity
   (`09-identity.tf`: subscriber, the two secrets, database login).
3. In `infra/k8s/apps/staging/29-explainer.yaml`: the image tag from the images workflow,
   `LLM_ENABLED: 'true'`, `replicas: 1`. The dashboard finds it at `EXPLAINER_URL`
   (`25-app-dashboard.yaml`).
4. Per installation: an admin turns on "AI summary" on the dashboard's Settings page (ADR 0036), which sets
   `tenants.ai_review` and shows the "Ask AI" button on PR pages; by hand:
   `UPDATE tenants SET ai_review = true WHERE tenant_id = '<installation id>';`
   (as the database admin through `db-proxy`).

## Free models for testing

`LLM_PROVIDER=openai_compatible` calls any OpenAI-compatible chat completions API instead of Claude:
one `POST {LLM_BASE_URL}/chat/completions` per model, not streamed. It sends the same prompt and
applies the same checks: the answer must be the JSON object asked for, and every number in it must
appear in the input, or nothing is stored. Reasoning models' `reasoning` and `reasoning_content`
fields are ignored, and a `<think>...</think>` block in the answer is removed before parsing.
`llm_model` records the model that actually answered (as the API names it).

Models are tried in order, `LLM_MODEL` then `LLM_FALLBACK_MODELS`. A 429, a 5xx, a timeout, an
unreachable server or an empty answer moves on to the next model; a 429 whose `Retry-After` is 10
seconds or less is waited out first. Anything else (another 4xx, an answer cut off at its token
limit, an answer that does not parse, a number not in the input) means no summary, as with Claude.
Free reasoning models can be slow; raise `LLM_TIMEOUT_SECONDS` to 60 or more. "Ask AI" waits for the
whole chain; past the dashboard's `EXPLAINER_TIMEOUT_SECONDS` (120) the page asks the user to
reload, and the summary appears once stored.

> **Privacy.** Free providers may log or train on prompts, and the prompt holds the PR's title and
> diff (redacted as above). Use this only on repositories where that is acceptable. It stays opt-in:
> `LLM_ENABLED` is off by default and `tenants.ai_review` is off for every installation, so nothing
> leaves the installation by default.

The default for testing, the Gonka broker (free tier: 1M tokens, 6 requests a minute, with a key):

```
LLM_PROVIDER=openai_compatible
LLM_BASE_URL=https://proxy.gonkabroker.com/v1
LLM_MODEL=zai-org/GLM-5.3-Flash
LLM_FALLBACK_MODELS=deepseek-ai/DeepSeek-V4-Flash-0731,MiniMaxAI/MiniMax-M2.7
LLM_API_KEY=<the Gonka key>
```

Alternatives:

| Provider | `LLM_BASE_URL` | `LLM_MODEL` | Key |
| --- | --- | --- | --- |
| OpenRouter | `https://openrouter.ai/api/v1` | `nvidia/nemotron-3-ultra-550b-a55b:free` | A free key; about 50 requests a day |
| Kilo gateway | `https://api.kilo.ai/api/gateway` | `nvidia/nemotron-3-ultra-550b-a55b:free` | None: leave `LLM_API_KEY` empty |
| A local server (Ollama, llama.cpp) | `http://localhost:11434/v1` | Any it serves | None |

Models from several providers cannot be mixed: all models go to the one `LLM_BASE_URL`.

In staging, the Gonka values are in `infra/k8s/apps/staging/29-explainer.yaml`, commented. The key
goes in Secret Manager as `riffle-staging-llm-api-key`, which Terraform does not create:

```bash
gcloud secrets create riffle-staging-llm-api-key --replication-policy=automatic
gcloud secrets versions add riffle-staging-llm-api-key --data-file=-
gcloud secrets add-iam-policy-binding riffle-staging-llm-api-key \
  --member=serviceAccount:<the explainer's service account> --role=roles/secretmanager.secretAccessor
```

then uncomment the `LLM_API_KEY` entry in `infra/k8s/platform/secrets/explainer-secrets.yaml`.

## Tests

```bash
pip install -r requirements.txt -r requirements-dev.txt
python -m pytest tests -q        # EXPLAINER_TEST_DATABASE_URL=... also runs the Postgres tests
```

No API key or network: Claude and GitHub are fakes, and the OpenAI-compatible provider talks to a
local fake server. CI job `explainer`.
