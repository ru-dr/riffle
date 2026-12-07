> **Not built.** No service serves `POST /v1/outcomes`. Intake answers only
> `POST /webhook`, `/healthz`, `/readyz` and `/metrics`
> (`services/intake/internal/server/server.go`), and the load balancer routes
> only `/webhook`, `/healthz` and `/app` (`infra/k8s/platform/gateway/routes.yaml`).
> This page describes the contract that is written, so you can see what is
> planned. Nothing here can be called yet.

The Outcomes API is meant to let an organisation report what Riffle cannot
see on GitHub: an internal revert, an incident, a failure in internal CI. Its
body is the contract `contracts/outcome_import.schema.json` (version 1.0).

## What exists today

Outcomes come only from GitHub. The
[outcome labeller](/docs/architecture/outcome-labeler) reads closed PRs,
pushes to the default branch and CI results on it, and writes the labels into
`mined_prs` with the repo miner's own rules. Anything outside GitHub is not
seen.

## Request shape

```http
POST /v1/outcomes
Content-Type: application/json

{
  "event_id": "inc-2026-0412",
  "repo": "acme-corp/web",
  "target": {"commit_sha": "4f1c0e9a8b7d6c5e4f3a2b1c0d9e8f7a6b5c4d3e"},
  "outcome": "incident",
  "severity": 2,
  "occurred_at": "2026-11-30T14:05:00Z",
  "source": "internal-incidents"
}
```

| Field | Required | Meaning |
| --- | --- | --- |
| `event_id` | yes | The sender's unique id, up to 128 characters. A resend with the same id is ignored |
| `repo` | yes | `owner/name` |
| `target` | yes | What the outcome is about, at least one of the three keys below |
| `target.commit_sha` | | A 40-character commit SHA |
| `target.pr_number` | | A PR number |
| `target.external_change_id` | | An id from another system, up to 64 characters (for example `D12345678`), matched through link rules |
| `outcome` | yes | `revert`, `incident`, `ci_fail`, `hotfix` or `clean` |
| `severity` | | 1 to 4; 1 is worst |
| `occurred_at` | yes | When it happened (date-time) |
| `source` | | A free label for audit, up to 64 characters, for example `internal-ci` |

No other key is allowed. The body never carries code or diffs.

## Authentication

The contract says a request is signed with the secret that
`org_rules` names in `sources.outcome_import.secret_ref` (a secret
reference, never the value), and that the endpoint accepts outcomes only when
`sources.outcome_import.enabled` is true (default `false`). The signature's
header and algorithm are not specified yet.

## Idempotency and retries

The import is idempotent on `event_id`: sending the same event again is
ignored, so a sender may retry freely. Nothing else is decided: response
codes, rate limits and how long ids are remembered are open.

## How imported outcomes become labels

In the contracts, an imported outcome is the label source `external_import`:

- It can make a PR's `label_bad` positive only if `external_import` is in the
  rules' `labels.target_sources`. The default list is `revert`, `ci_fail` and
  `hotfix`.
- Its weight in the repository's own model can be set with a
  `label_source` rule (`value` 0 to 2, optional `window_days`).
No code reads `external_import` today, so none of this changes a label yet.
See [Labels and maturity](/docs/concepts/labels) for how the labels that are
built work.
