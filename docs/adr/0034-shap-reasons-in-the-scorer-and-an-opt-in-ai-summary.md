# 0034: SHAP reasons in the scorer, and an opt-in AI summary

- **Date:** 2026-12-03
- **Status:** Accepted
- **Owners:** #9 Inference, #12 Maintainer triage view

## Context

The dashboard must show why a PR ranks where it does (ADR 0020: reasons on the dashboard only, never on GitHub). The README and ADR 0014 plan SHAP reasons with templates and an explainer service with an optional LLM, but nothing said where the reasons are computed, where they are stored or how a tenant turns the LLM on. `contracts/explain.schema.json` (`POST /v1/explain`) was planned and never written. `score_results` is append-only, and the score log holds the model's inputs but goes only to encrypted Parquet (ADR 0024). The model is loaded only in the scorer; `pipelines/training/outcome/shap_report.py` already explains it with LightGBM's built-in TreeSHAP. The config compiler that would read `org_config` (`llm.provider`) does not exist yet.

## Decision

- **The scorer computes the reasons**, in `services/scorer/scorer/explain.py`, after the score is stored and published: LightGBM's exact TreeSHAP (`pred_contrib=True`) on the outcome member, averaged over the bundle's seeds, on exactly the encoded row the score used. No second read, so it is point in time by construction.
- **What is explained is the rank** (`merge_first`): per input, `(clean - nowhere) + 0.6 x (rework - nowhere)` of the per-class SHAP values. Positive raises the rank, negative lowers it. The top 5 by absolute weight are kept.
- **Text comes from a template table** in `explain.py` (about 70 common inputs: label plus value formatted by kind), and `<input> = <value> raised/lowered its rank` for the rest. An unknown value is shown as "unknown", never 0.
- **Off the critical path:** a pool of 2 threads, waited for at most `EXPLAIN_TIMEOUT_SECONDS` (2). A failure or timeout is logged and counted; the score, its messages and its acknowledgement are unchanged. Unranked and redelivered scores get no explanation.
- **Storage:** table `explanations` (migration `20261205000001_explanations.sql`), one row per ranked score keyed by `delivery_id`, row-level security like `score_results`; contract `contracts/explanation.schema.json` 1.0. `riffle_app` may insert rows and update only the `llm_*` columns. `ScoreResult.explanation` stays null.
- **The AI summary is opt-in, three times over:** the explainer runs only when deployed (staging: replicas 0), only with `LLM_ENABLED=true` and an `ANTHROPIC_API_KEY` (Secret Manager `riffle-staging-anthropic-api-key`), and only for installations with `tenants.ai_review = true` (new column, default false). Until the config compiler reads `org_config`, that column stands for `llm.provider: hosted` with `send: diff_hunks`.
- **The explainer** (`services/explainer`) reads `score-results` (new subscription `explainer-score-results`), finds the reasons by `delivery_id`, reads the PR's title and diff as the GitHub App (capped at 12,000 characters, `org_config`'s default `llm.excluded_paths` left out, secret-looking lines redacted), calls Claude (`LLM_MODEL`, default `claude-sonnet-5-5`, server-side refusal fallback) for a 2-3 sentence summary and a short checklist, and writes them once.
- **ADR 0020's narration rules apply:** every number in the answer must appear in its input or nothing is stored; a timeout, refusal or cut-off answer stores nothing; at most `LLM_MAX_CALLS_PER_HOUR` (60) calls per installation per pod.
- **The dashboard** shows both on the PR page (`services/app/components/explanation-slot.tsx`), the summary labelled "AI summary (optional, off by default)".

## Options not taken

| Option | Why not |
| --- | --- |
| Compute the reasons in the explainer from `score-log` (the infra handover's suggestion) | Needs a second copy of every model in a second service, kept in step with the scorer's model swaps; the score log is a training record, and its rows can be dropped (ADR 0024) |
| Explain the full blend (XGBoost, logistic regression, calibration) with KernelSHAP | Slow and approximate per PR; the LightGBM member is the largest share of the blend and its SHAP values are exact and cheap |
| Scorer calls the explainer over HTTP before publishing (the old `POST /v1/explain`) | Puts the explainer on the scoring path; ADR 0020 already moved the reasons off GitHub, so nothing needs them before the score is out |
| Reasons in `score_results.explanation` | `score_results` is append-only and the explainer's later summary would need an update there |
| A separate `explanations` Pub/Sub topic | The explainer can find the row from the existing `score-results` message; one fewer topic |
| Opt-in through `org_config` `llm.provider` now | Nothing reads `org_config` yet; a column can be set today and replaced when the compiler lands |

## Consequences

- **Scorer:** a few milliseconds of TreeSHAP and one insert per ranked score, after the message is published. New metrics `riffle_scorer_explanations_total{result}` and `riffle_scorer_explain_seconds`; `EXPLAIN=false` turns it off.
- **Contracts:** new `explanation.schema.json` 1.0; the planned `explain.schema.json` row is replaced in `contracts/README.md`.
- **Infra:** `explainer-score-results` in `infra/pubsub/topics.json`; the explainer's identity gets a subscriber role, the database login and the secrets `anthropic-api-key` and `github-app-private-key`; `explainer-secrets` via External Secrets; Argo CD app `29-explainer.yaml` at replicas 0; CI job and image `explainer`.
- **Invariants:** the LLM is never on the scoring path (it only fills in text after the score is out); nothing leaves the installation by default (three switches, all off); no reasons or summary on GitHub; scores are unchanged.
- **The reasons approximate the blend.** They come from one of its three members, and the page says so.

## Revisit if

- The reasons and the blend disagree often on direction for the top inputs (check with `shap_report.py` against the blend's own sensitivity).
- The config compiler reads `org_config`: then `llm.provider`, `llm.send`, `llm.excluded_paths` and `llm.max_calls_per_hour` replace `tenants.ai_review` and the fixed defaults.
- Explanation inserts show up in the scorer's latency, or the explanation pool times out often.

## Open

- A response cache, and a per-installation limit shared across pods (today it is per pod).
- A dashboard switch for `tenants.ai_review`, and who may flip it.
- Wording for the remaining inputs that use the generic line.
