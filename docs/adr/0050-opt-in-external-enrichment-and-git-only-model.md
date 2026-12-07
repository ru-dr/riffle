# 0050: Opt-in external enrichment for live PRs, and a git-only model for the rest

- **Date:** 2026-12-07
- **Status:** Accepted
- **Owners:** #5 Ingestion and #9 Inference, with #2 Training and #8 GitHub App

## Context

The global model is trained on the repo miner's rows, which include LLM flags (the diff sent to an LLM) and OSV lookups. The pr-miner mines live PRs with the same code (ADR 0027) but with the LLM, Semgrep and OSV off, because nothing may leave the installation by default. Live rows therefore lacked inputs the model was trained with. Some accounts are willing to send a redacted diff to an LLM; most are not, and the LLM must never be on the correctness path.

## Decision

- org_rules 5.6 adds `model.enrichment` (org-only): `enabled` (default false), `llm_provider` (`hosted`: Riffle's LLM on Gonka; `own`: the account's OpenAI-compatible endpoint), `llm_endpoint`, `llm_model`, `llm_timeout_seconds`, `llm_max_concurrent`. It lives in org_rules because it decides which model serves.
- With it on, the pr-miner runs the batch miner's LLM flags and OSV lookups on in-scope PRs, with batch's scope and skip rules; Semgrep never runs live. pr_features 1.1 carries `enrichment` and `llm_status` (`off`, `skipped`, `empty`, `ok`, `fail`).
- A second global model, `riffle-outcome-setup-g-gitonly`, is trained without LLM, OSV or Semgrep inputs (`RIFFLE_VARIANT=gitonly`). The scorer uses it for every PR not enriched, and for a PR whose LLM call failed, when one is registered (`MODEL_NAME_GITONLY`).
- An own endpoint's key is stored KMS-encrypted in `tenant_secrets` (migration `20261216000001`). The dashboard may only encrypt; the pr-miner and the explainer decrypt per request. The explainer's Ask AI uses an account's own endpoint when it set one, and gives no summary rather than falling back to another model.
- Training applies the same input rules the scorer reads from the bundle's `meta.json` (Semgrep nulled, a blank OSV answer on a PR without a dependency manifest is 0).

## Options not taken

| Option | Why not |
| --- | --- |
| Enrich every PR by default | Breaks "nothing leaves the installation by default" |
| Score unenriched rows with the enriched model | Its LLM and OSV inputs would always be null, unlike its training rows |
| Wait for the LLM before publishing | Puts the LLM on the correctness path; a slow call would hold a PR back |

## Consequences

- The LLM stays off the correctness path: a failed or slow call leaves the LLM columns null, sets `llm_status` to `fail`, and the git-only model scores the PR.
- Nothing leaves by default; an owner opts in per account in Settings.
- Hosted enrichment stays off until `riffle-staging-gonka-private-key` and `riffle-staging-gonka-address` have versions and `infra/k8s/platform/secrets/enrichment-secrets.yaml` is enabled.
- Two global models are trained and promoted.

## Revisit if

- The git-only model is not much worse than the enriched one on the same rows; then one model is simpler.
- An account asks for enrichment per repository rather than per account.

## Open

- How the git-only model's quality compares with the enriched one on live rows is not measured yet.
