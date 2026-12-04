# 0036: Installation settings edited on the dashboard

- **Date:** 2026-12-06
- **Status:** Accepted
- **Owners:** #8 GitHub App (dashboard), #9 Inference (scorer)

## Context

The dashboard's Settings page showed the ranking defaults read-only: no config compiler reads `.github/riffle.yml`, so every installation was ranked with `org_config`'s defaults. Maintainers want a different queue order (ADR 0019 defines `merge_first` and `risk_first`), different band cut-offs, some repositories left unranked, and to opt in to the AI summary (ADR 0034) without an operator running SQL. The scorer already reads per-tenant rows from Postgres under row-level security (plans, ADR 0025). Riffle must keep failing open, never hide a pull request, and keep settings out of what the model sees.

## Decision

- **Storage** (migration `infra/db/migrations/20261207000001_tenant_settings.sql`):
  - `tenant_settings`: one row per tenant, `config` jsonb holding an `org_config` document with only the keys the page edits, plus `updated_at` and `updated_by` (GitHub login). Row-level security like every tenant table; `riffle_app` may select, insert and update, not delete; `riffle_readonly` reads it.
  - `repos.enabled boolean NOT NULL DEFAULT true`. The installation worker's upsert does not touch it, so a reinstall keeps it.
  - The AI summary switch stays `tenants.ai_review` (ADR 0034), now set from the page.
- **Contract** `contracts/org_config.schema.json` 5.0 to 5.1: `ranking.mode` (`merge_first` default, `risk_first`; ADR 0019's custom formula is not built) and `rank_bands.min_scored_prs` (5 to 500, default 20, the scorer's former constant). `score_result` and `score_log` 1.1 to 1.2: `unranked_reason` gains `repo_disabled`.
- **What is editable, and only what the scorer honours:**
  - Ranking mode. `merge_first`: `p_lands_clean + 0.6 x p_lands_after_rework`. `risk_first`: `p_merge x p_label_bad`, where `p_label_bad` is P(revert or hotfix | merged) from setup G; a score without it falls back to `merge_first` and records that mode. Only `merge_first` scores get SHAP reasons, because the reasons explain that formula.
  - `rank_bands.percentile.senior_recommended_top_fraction` and `review_first_top_fraction` (0 to 1, senior at most review first), and `rank_bands.min_scored_prs`.
  - Each repository on or off. Off: the PR is still scored, stored, published and listed, unranked with `repo_disabled`. A repository that is off does not count toward the free plan's 5 ranked repositories.
  - The AI summary opt-in, off by default.
  - The plan is shown read-only.
- **Scorer** (`services/scorer/scorer/settings.py`): reads the row and the repositories turned off as the tenant, caches them per tenant for `SETTINGS_CACHE_SECONDS` (60), validates the document against the schema and its code checks. No row, an invalid document or a failed read give the defaults; a failed read is not cached.
- **Who may save:** the account itself for a personal account; for an organisation, a user GitHub reports as `state: active, role: admin` on `GET /user/memberships/orgs/{org}` with the user's own token. This needs the App's organisation permission Members (read). A failed or refused check means read-only, never allowed. Everyone who can see the installation can view the page.
- **Writes:** a Next.js Server Action (`services/app/app/i/[installation]/settings/actions.ts`) that rechecks the session, visibility, the admin check and every value (`services/app/lib/settings-model.ts`, whose bounds and defaults a test compares with the schema), then writes in one `withTenant` transaction. Next.js rejects a POST whose `Origin` is not the host.
- **Page:** sections Ranking, Bands, Repositories (searchable, with switches), AI summary, Plan and Installation, a live preview of the open PRs' bands under the form's values, a save bar with unsaved-changes state, toasts and "Restore defaults" for ranking and bands.

## Options not taken

| Option | Why not |
| --- | --- |
| Build the config compiler and read `.github/riffle.yml` first | Larger work (merging org and repo files, locked keys, notices); the page needs only a few keys now, stored as the same `org_config` document so the compiler can take over |
| Columns per setting instead of an `org_config` document | Duplicates the contract in SQL; the document keeps `org_config` the source of truth and validates as is |
| Hide or skip scoring a repository that is off | Breaks fail open and leaves gaps in the training data; the PR is scored and listed unranked instead |
| Treat anyone who can see the installation as an admin | GitHub grants installation visibility to members; changing how a whole organisation's queue is ordered needs an owner |
| Offer the custom formula of ADR 0019 | Its grammar is still open (ADR 0019, Open) |
| Let a failed admin check fall back to allowed | A missing permission would let every member change settings |

## Consequences

- New table and column (migration `20261207000001`), applied before the services that read them; until then the scorer falls back to the defaults and the dashboard's queue counts fail.
- The scorer image copies `contracts/org_config.schema.json`. New variable `SETTINGS_CACHE_SECONDS`.
- `services/app-github` shows `repo_disabled` on the check run; the dashboard labels it.
- After a change of ranking mode, bands start again: they are cut from scores of the same mode, so each repository needs `min_scored_prs` scores in the new mode.
- The PR page explains a band with the settings in force now, which may differ from those in force when it was scored; the stored band is shown.
- Invariants: settings never reach the model (ordering and bands only, not `org_rules`, no retrain); the system fails open; nothing is hidden, merged or approved; nothing leaves the installation unless an admin turns the AI summary on and an operator runs the explainer; the LLM stays off the scoring path. No conflict.

## Revisit if

- The config compiler lands: decide whether the page writes to `.github/riffle.yml` or stays the override.
- Most installations that pick `risk_first` switch back, or `p_label_bad` gains no skill on new repositories.
- Owners ask for roles below organisation owner (for example repository admins).

## Open

- An audit log of settings changes (ADR 0019 asks for one); only the last save is kept.
- Whether the GitHub App's Members (read) permission is acceptable to every organisation; without it, organisation settings are read-only.
