# Contracts version history

Current versions are in each schema's `x-riffle-version`. Config files set
`schema_version: "major.minor"`. Compatibility is decided by the config
compiler, not the schema (ADR 0006): same major and a minor no newer than the
schema is accepted; one major behind is accepted with deprecated keys mapped
and a warning; anything else fails and the last valid config stays in force.

Minor: adds optional keys or changes a default. Major: renames or removes keys;
old keys are mapped for exactly one major, then rejected.

## `org_rules.schema.json`

| Version | Date | Changes | Migration |
| --- | --- | --- | --- |
| 5.6 | 2026-12-07 | `model.enrichment` (ADR 0050, org only): `enabled` `false`, `llm_provider` `hosted` (or `own`), `llm_endpoint`, `llm_model`, `llm_timeout_seconds` `60`, `llm_max_concurrent` `2`. Opt-in external enrichment for live PRs; decides whether the enriched or the git-only model serves. An own endpoint's key is never here: it is in `tenant_secrets` | None. Files without the block keep enrichment off |
| 5.5 | 2026-12-03 | `model.lifecycle` (ADR 0037): `retrain` (`enabled` `true`, `schedule` `weekly`, `min_new_outcomes` `200`, `on_drift` `true`), `promotion` (`max_skill_drop` `0.005`, `calibration_limit` `0.03`), `auto_rollback` (`enabled` `true`, `window_days` `14`, `min_outcomes` `200`, `max_skill_drop` `0.05`), `calibration.method` `none`. Read by `health.py`, `promote.py` and the trainer for a tenant's repo models | None. Files without the block get the defaults |
| 5.4 | 2026-10-16 | `labels.merge_outcome` (ADR 0009): `enabled`, default `true`; `rework_grace_seconds`, `abandon_days`, `close_reason_classifier`, `stale_bot_logins`, `unwanted_labels`. A second target beside `label_bad` | None. Set `enabled: false` to mine `label_bad` only |
| 5.3 | 2026-09-29 | `labels.target_sources`, default `revert`, `ci_fail`, `hotfix` (ADR 0002). Label weights apply to the per-repo layer only | None. Files without the key get the ADR 0002 target |
| 5.2 | 2026-09-29 | `labels.unobserved` gains `downweight`, now the default. New `labels.unobserved_weight`, default 0.5 | Set `unobserved: mask` to keep 5.1 behaviour |
| 5.1 | 2026-09-29 | `labels.unobserved` (mask), `mining.flaky_detection`, `model.backfill`, `policy.languages` for `no_import_from` | None |
| 5.0 | 2026-09-29 | Split from the combined org config. Top-level `scope` renamed `level`. New `model` block with `per_repo_layer` and `disabled_features`, moved from settings. Version format changed to `"major.minor"` | Rename `scope` to `level`. Move `per_repo_layer`, `disabled_features`, and label weights out of settings |

Earlier drafts (1–4) were never merged and need no migration.

## `org_config.schema.json`

| Version | Date | Changes | Migration |
| --- | --- | --- | --- |
| 5.4 | 2026-12-07 | `mode` is read (ADR 0048): `shadow` scores and logs but posts nothing to GitHub; `off` stores PRs unranked with `mode_off`. Edited on the dashboard (Settings, General) and in `.github/riffle.yml` | None. The default, `active`, is today's behaviour |
| 5.3 | 2026-12-07 | `pr_output.post_comment` defaults to `false` and means one band-only comment per PR, edited in place, never the score or reasons (ADR 0020); `pr_output.bands_with_comment` lists the bands that get it. Edited on the dashboard (Settings, On GitHub) and read by `app-github` | None. A stored `true` from 5.2 now turns the comment on |
| 5.2 | 2026-12-07 | `monitoring.drift` (ADR 0037, org only): `enabled` `true`, `metric` `psi`, `threshold` `0.2`, `window_days` `7`, `reference_days` `90`, `min_prs` `50`, `notify` `dashboard`. Monitoring only; written to `model_health` | None. Files without the block get the defaults |
| 5.1 | 2026-12-06 | `ranking.mode` (ADR 0019): `merge_first` (default) or `risk_first`; the custom formula is not built. `rank_bands.min_scored_prs`, default 20 (the scorer's former fixed minimum). An installation's own values are edited on the dashboard and stored in `tenant_settings` (migration `20261207000001`, ADR 0036); the scorer honours these two keys and `rank_bands.percentile`'s two fractions | None. Files without the keys get the defaults, which match 5.0's behaviour |
| 5.0 | 2026-09-29 | First merged version. Combines the team's v1 settings draft with the rules split: loading order, `locked_keys`, `mode`, commands, reviewer routing, availability, review targets, reminders, size labels, LLM privacy (default `provider: none`), audit, `floors` (decision pending), `quiet_authors`, holdout, tie-break, per-component overrides | None; first release |

## `mined_features.schema.json`

| Version | Date | Changes |
| --- | --- | --- |
| 1.0 | 2026-09-29 | Nine repo-local columns and narrator evidence |

## `mined_dataset.schema.json`

| Version | Date | Changes |
| --- | --- | --- |
| 1.3 | 2026-10-23 | Optional `llm_diff_truncated` (the LLM diff cap cut code the model would have read; null when no call was made) and `szz_window_closed` (the SZZ window for the PR has closed; null when not computed). Both are marked `x-riffle-non-input`, as are `merge_via`, `open_snapshot` and the provenance columns; every column computed from the diff range carries `x-riffle-diff-derived: true`, which `frames.diff_derived_columns()` reads (miner v7.0.0) |
| 1.2 | 2026-10-19 | Optional `outcome_3class`, `nowhere_reason`, `ci_fail_flaky_only`, `author_confirmed_maintainer` (miner v5.0.0) |
| 1.1 | 2026-10-19 | Optional `miner_version`, `miner_commit`, `llm_model`, `llm_prompt_version`, `domain` (miner v4.0.0 writes them on every row) |
| 1.0 | 2026-10-18 | The repo miner's training row as of miner v2.2.0: 199 columns, features at open (ADR 0010), breakage labels (ADR 0002) and merge-outcome labels (ADR 0009) |

## `mined_snapshot.schema.json`

| Version | Date | Changes |
| --- | --- | --- |
| 1.4 | 2026-10-23 | Follows `mined_dataset` 1.3: the same two optional columns, `x-riffle-non-input` and `x-riffle-diff-derived` keywords. `changes_requested_count` and `approvals_count` may be null (unknowable: a dismissed review in an old capture). The `*_since_prev` columns compare with the previous candidate moment, kept or capped out (miner v7.0.0) |
| 1.3 | 2026-10-19 | Optional `snapshot_weight` (1 / the PR's snapshot count) and `moment_bucket` (miner v6.0.0) |
| 1.2 | 2026-10-19 | Optional `outcome_3class`, `nowhere_reason`, `ci_fail_flaky_only`, `author_confirmed_maintainer` (miner v5.0.0) |
| 1.1 | 2026-10-19 | The same 5 optional provenance and domain columns as `mined_dataset` 1.1 |
| 1.0 | 2026-10-19 | PR snapshot rows (miner v3.1.0): every `mined_dataset` column plus 9 identity and 20 state columns |

## `mined_commit_features.schema.json`

| Version | Date | Changes |
| --- | --- | --- |
| 1.1 | 2026-10-23 | Columns computed from the diff range carry `x-riffle-diff-derived: true`. No column added or changed (miner v7.0.0) |
| 1.0 | 2026-10-19 | Code features per head commit a PR had while open (miner v3.1.0) |

## `pr_event.schema.json`

| Version | Date | Changes |
| --- | --- | --- |
| 1.0 | 2026-11-26 | First schema file for the event intake publishes on `pr-events` (the shape in the root README). `delivery_id` gains a `:<pr_number>` suffix when one check suite delivery names several PRs |

## `pr_features.schema.json`

| Version | Date | Changes |
| --- | --- | --- |
| 1.1 | 2026-12-07 | Optional `enrichment` (the account's external enrichment was on) and `llm_status` (`off`, `skipped`, `empty`, `ok`, `fail`), ADR 0050. The scorer uses the git-only model when the PR was not enriched or the LLM call failed |
| 1.0 | 2026-11-27 | One live PR as a `mined_dataset` row, from the pr-miner to the scorer (ADR 0027); `disabled_sources` lists the miner sources left off |

## `score_result.schema.json`

| Version | Date | Changes |
| --- | --- | --- |
| 1.3 | 2026-12-07 | `unranked_reason` gains `mode_off`, and an optional `mode` (`active`, `shadow`, `off`) carries the repository's org_config mode; app-github posts nothing in `shadow` or `off` (ADR 0048). A result without `mode` is treated as `active` |
| 1.2 | 2026-12-06 | `unranked_reason` gains `repo_disabled`: an admin turned the repository off on the dashboard's Settings page (`repos.enabled`, migration `20261207000001`, ADR 0036). The PR is still scored, stored and shown, without a rank. Consumers show it like any other unranked reason |
| 1.1 | 2026-12-04 | `unranked_reason` gains `plan_limit`: the repo is outside the tenant's plan limit (free ranks the 5 earliest-added repos; migration `20261204000001`). Consumers show it like any other unranked reason |
| 1.0 | 2026-11-27 | First schema file for what the scorer stores and publishes on `score-results`: the outcome probabilities, reasons and labels of setup G, `rank_score` with its `rank_mode` and band, `model_version` with `miner_version`, and the unranked reasons (`model_unavailable`, `not_outside_contributor`, `scoring_failed`, `invalid_input`). Replaces the root README's `risk_score` shape; `score_results` follows in migration `20261127000002` |

## `score_log.schema.json`

| Version | Date | Changes |
| --- | --- | --- |
| 1.3 | 2026-12-07 | `unranked_reason` gains `mode_off`, as in `score_result` 1.3 |
| 1.2 | 2026-12-06 | `unranked_reason` gains `repo_disabled`, as in `score_result` 1.2 |
| 1.1 | 2026-12-04 | `unranked_reason` gains `plan_limit`, as in `score_result` 1.1 |
| 1.0 | 2026-11-27 | One row per score with the model's inputs, published on `score-log` after the score is stored (ADR 0024) |

## `explanation.schema.json`

| Version | Date | Changes |
| --- | --- | --- |
| 1.0 | 2026-12-03 | First schema file: a row of `explanations` (migration `20261205000001`), the top SHAP reasons the scorer writes for a ranked score and the optional LLM summary and checklist the explainer adds (ADR 0034). Replaces the planned `explain.schema.json` (`POST /v1/explain`) |
| 1.1 | 2026-12-03 | Optional `attribution` (migration `20261206000001`): how the rank and the three probabilities were built from a typical PR's, per input (top 20 with values, the rest as one part, all inputs' rank parts as arrays), per group and for the rest of the blend, adding up exactly to the stored score (ADR 0035). `llm_summary` is now 3 or 4 sentences |

## `installation_event.schema.json`

| Version | Date | Changes |
| --- | --- | --- |
| 1.0 | 2026-11-26 | Installation and repository events intake publishes on `installation-events` for the tenant workflow (ADR 0025) |

## `outcome_event.schema.json`

| Version | Date | Changes |
| --- | --- | --- |
| 1.0 | 2026-12-03 | Outcome events intake publishes on `outcome-events` for the outcome labeler: PR closed or reopened, pushes to the default branch (commit ids only), check suites completed on the default branch |

## `outcome_import.schema.json`

| Version | Date | Changes |
| --- | --- | --- |
| 1.0 | 2026-09-29 | `POST /v1/outcomes` body |

## `mined_history.schema.json`

| Version | Date | Changes |
| --- | --- | --- |
| 1.0 | 2026-09-29 | Go miner run manifest and six Parquet tables (ADR 0004) |
| 1.1 | 2026-11-28 | Marked `deprecated`: the Go miner was never built; the repo miner's `mined_*` tables and `mined_prs` replaced it. No key changes |
