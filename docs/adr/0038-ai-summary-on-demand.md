# 0038: The AI summary is written on demand, from an "Ask AI" button

- **Date:** 2026-12-03
- **Status:** Accepted
- **Owners:** #9 Inference, #12 Maintainer triage view

## Context

ADR 0034 made the AI summary automatic: the explainer read every message on `score-results` and, for each ranked score of an installation with `tenants.ai_review = true`, called the LLM and stored the summary. That sends every opted-in PR's title and diff to the LLM whether or not anyone reads the summary, spends the provider's quota on PRs nobody opens (the free Gonka tier used in staging allows 6 requests a minute), and summarises every push again. The owners decided the summary must not be generated automatically: a person asks for it on the PR page. This ADR amends ADR 0034's automatic behaviour; the rest of ADR 0034 (reasons in the scorer, the prompt, ADR 0020's numbers check, the three switches) stands.

## Decision

- **No automatic LLM calls.** The explainer no longer summarises scores from `score-results`.
- **`POST /explain` on the explainer's existing port (8080)**, body `{"tenant_id", "delivery_id", "regenerate"?}`. It checks `LLM_ENABLED` and the provider, then `tenants.ai_review`, reads the `explanations` row under row-level security (`set_config('app.tenant_id', ...)` per transaction, as before), and calls the LLM with the same prompt and the same `numbers_grounded` check. It writes `explanations.llm_*` and returns the summary.
- **Idempotent per `delivery_id`:** a stored summary is returned as is (`"cached": true`, no LLM call, not counted against the limit) unless `regenerate` is true, which replaces it. Two requests for the same score at once make one LLM call per pod (a lock per `delivery_id`). The SQL keeps `WHERE llm_summary IS NULL` for a first write, so a second pod cannot overwrite it; only `regenerate` updates unconditionally.
- **Rate limit:** `LLM_MAX_CALLS_PER_HOUR` (default 60) per installation per pod, as before; over it the answer is 429.
- **Synchronous**, not 202 and poll. The answer comes when the LLM has answered. The dashboard waits up to `EXPLAINER_TIMEOUT_SECONDS` (default 120); the Gateway's timeout for app-dashboard is raised to 150 s (`infra/k8s/platform/gateway/backend-policies.yaml`; the load balancer's default is 30 s). A caller that gives up early loses nothing: the explainer still stores the summary, and asking again returns it.
- **Statuses:** 200 summary; 400 bad body; 403 not opted in; 404 no explanation row for that installation; 429 rate limited; 500 Postgres; 502 no usable answer (timeout, refusal, error, a number not in the input); 503 LLM off. Errors carry `{"error", "message"}`.
- **The dashboard** (`services/app/components/explanation-slot.tsx`): with `ai_review` on and no summary stored, the summary box shows the plain sentence from the numbers and an "Ask AI" button; once a summary exists it shows it with a small "Regenerate" button; with `ai_review` off it shows no button and no AI text, even a summary stored earlier. The button calls the server action `askAi` (`services/app/app/i/[installation]/ask-ai-action.ts`), which checks the session and `canSee`, then calls `POST {EXPLAINER_URL}/explain` (`EXPLAINER_URL=http://explainer.riffle-serving.svc.cluster.local:8080`). Pending and error states are shown under the button; on success the page refreshes.
- **`tenants.ai_review` now only means the button is shown** (and the explainer accepts requests for that installation).
- **The `score-results` consumer stays, as an acknowledge-only drain, and only when configured.** When `SUBSCRIPTION_EXPLAINER_SCORE_RESULTS` and `PUBSUB_PROJECT_ID` are set, each message is acknowledged unread; without them the explainer serves HTTP only and starts cleanly. Removing the consumer outright would leave the `explainer-score-results` subscription (Terraform, `infra/pubsub/topics.json`, the subscriber role in `infra/terraform/envs/staging/09-identity.tf`) to fill up a backlog until it is removed, and removing it means a Terraform change and apply; the drain needs no infra change now.
- **Network:** `allow-dashboard-to-explainer` (only `app-dashboard`, port `http`) replaces `allow-scorer-to-explainer`, which nothing used: the scorer never calls the explainer (ADR 0034).

## Options not taken

| Option | Why not |
| --- | --- |
| Keep the automatic summary and add the button only for "Regenerate" | Still sends every opted-in PR's diff to the LLM; the owners decided against automatic calls |
| `202 Accepted` and the dashboard polls | Needs job state in the explainer (per pod) or a status column, and a polling client; the synchronous call with a raised Gateway timeout does the same for one user and one PR, and a timed-out call still stores its summary |
| Remove the `score-results` consumer and its subscription now | A Terraform change and apply (topics, identity) for no user-visible gain; the drain keeps the subscription empty until it is removed |
| Keep the consumer and require the subscription setting | The staging pod crashlooped on the missing `SUBSCRIPTION_EXPLAINER_SCORE_RESULTS`; the on-demand path does not need Pub/Sub |
| The dashboard calls the LLM itself | Puts provider keys and the numbers check in the web tier; the explainer already has both, and its identity is the only one with the LLM secrets |
| A shared token between the dashboard and the explainer | The network policy already lets only `app-dashboard` in; a token can be added if the explainer is ever reachable from elsewhere |

## Consequences

- **Explainer** (`services/explainer`): `worker.Worker.explain` replaces `handle`; `store.save_summary` returns the new `llm_at` and can replace a summary; `__main__` serves `POST /explain`. New metric `riffle_explainer_requests_total{result}`; `riffle_explainer_latency_seconds` now times requests; `riffle_explainer_messages_total` counts only `ignored`. `WORKERS` is gone. Tests cover the endpoint, idempotency, the `ai_review` gate, the limit and the numbers check.
- **Dashboard** (`services/app`): `Explanation` carries `tenant_id` and `ai_review` (read in the same read-only transaction); new `lib/explainer.ts`, `components/pr/ask-ai.tsx`, the `askAi` server action; env `EXPLAINER_URL`, `EXPLAINER_TIMEOUT_SECONDS`.
- **Infra:** `EXPLAINER_URL` and `EXPLAINER_TIMEOUT_SECONDS` in `infra/k8s/apps/staging/25-app-dashboard.yaml`; `timeoutSec: 150` on app-dashboard's `GCPBackendPolicy`; the network policy above; comments and the unused `WORKERS` in `29-explainer.yaml`. The chart already makes the `explainer` Service on port 8080.
- **Contracts:** none. `explanation.schema.json` already says the `llm_*` columns are null unless the explainer wrote one; `riffle_app`'s column grant already allows the update.
- **Invariants:** the LLM is still never on the scoring path; nothing leaves the installation by default, and now nothing leaves without a click; no summary on GitHub.
- **Cost:** LLM calls follow reads, not pushes.

## Revisit if

- Users click "Ask AI" on most PRs they open, so waiting a minute each time is the common case: then pre-compute again, for example for the top of the queue only.
- Calls often outlast `EXPLAINER_TIMEOUT_SECONDS`: move to 202 and poll.
- The explainer runs more than one replica: the per-pod limit and the per-pod lock no longer bound calls per installation.

## Open

- When to remove the `explainer-score-results` subscription and the explainer's subscriber role.
- Who may click "Regenerate": today anyone who can see the installation, within the hourly limit.
