`POST /explain` is the explainer's only endpoint. The dashboard's "Ask AI"
button calls it. It is not public: it listens inside the cluster, and a
network policy lets only the dashboard reach it. The dashboard checks the
user's session and access before calling.

> The scorer never calls it. Reasons are written by the scorer itself; this
> endpoint only adds the optional AI summary (ADR 0038).

## Request

```http
POST /explain
Content-Type: application/json

{"tenant_id": "48213", "delivery_id": "8f2c…a91", "regenerate": false}
```

| Field | Meaning |
| --- | --- |
| `tenant_id` | The installation id, digits only |
| `delivery_id` | The score to summarise |
| `regenerate` | Optional, default false. True replaces a stored summary |

The call is synchronous: it answers when the LLM has answered, up to the
timeout per model tried. A caller that gives up early loses nothing; the
summary is still stored, and asking again returns it. Two asks for the same
score at once make one LLM call.

## Responses

| Case | Status | `error` |
| --- | --- | --- |
| A summary was already stored and `regenerate` is false | 200, `"cached": true` | |
| Written now | 200, `"cached": false` | |
| The body is not the JSON above | 400 | `bad_request` |
| The installation has not opted in | 403 | `not_opted_in` |
| No reasons stored for that score | 404 | `no_reasons` |
| Over the hourly limit for the installation | 429 | `rate_limited` |
| Postgres down | 500 | `error` |
| The LLM timed out, refused, failed, used a number not in its input, or gave a verdict on the PR ("safe to merge", "low risk") | 502 | `no_summary` |
| The LLM is turned off or not configured | 503 | `disabled` |

A summary is `{"delivery_id", "summary", "checklist": [...], "model", "at",
"cached"}`. An error is `{"error": "<case>", "message": "<one sentence>"}`.
Nothing is stored on any error.

## Caching and limits

A stored summary is returned as it is, with no LLM call and without counting
against the limit. The hourly limit (`LLM_MAX_CALLS_PER_HOUR`, default 60) is
per installation and, for now, per pod.

See [Explanations](/docs/concepts/explanations) and `services/explainer/README.md`.
