# 0035: Score attribution, stored with the reasons, drawn as one radial graph

- **Date:** 2026-12-03
- **Status:** Accepted
- **Owners:** #9 Inference, #12 Maintainer triage view

## Context

ADR 0034 stores the top 5 reasons per ranked score: SHAP values of the LightGBM member, as a share of the rank, with text. They say which inputs mattered but not how the rank was built: where a typical PR starts, how the inputs move each of the three outcome probabilities, how much the rest of the blend adds, and that the parts add up to the score on the page. Maintainers asked for a picture of that, and for a short plain-language story of it. The model has 161 inputs in 6 groups (size, tests, history, author, checks, intent). SHAP values are additive in the member's margins (log-odds per outcome), not in probabilities, and the rank is `p(clean) + 0.6 x p(rework)`. The model's inputs stay out of Postgres (ADR 0024).

## Decision

- **The scorer stores an attribution** with the reasons, in the new nullable column `explanations.attribution` (jsonb object; migration `infra/db/migrations/20261206000001_explanation_attribution.sql`), contract `contracts/explanation.schema.json` 1.1. It is computed in `services/scorer/scorer/explain.py` on the same encoded row, pool and timeout as the reasons; if it fails, the reasons are stored without it.
- **From margins to probabilities:** the member's TreeSHAP values (per outcome, averaged over seeds) are mapped to probabilities by integrating the softmax's gradient along the straight line from the base margins to this PR's margins (64 midpoint steps). The small quadrature remainder is shared out by each input's size, so every input's parts add up exactly to the member's probabilities and to 0 across the three outcomes.
- **Every part has a rank and three probabilities:** `base` (a typical PR), `member` (the LightGBM member's output), `final` (the stored score), the top `features` (20, with label, group, value and display text), `other` (the rest, with a count) and `blend` (the other members and the calibration: `final - member`). `base + features + other + blend = final`, exactly, for the rank and each probability. Per-group totals are kept in `groups`.
- **All inputs, compactly:** `all` holds three parallel arrays (`feature`, `group`, `rank`) for every input, largest first. It holds contributions only, never values, so the model's inputs still do not reach Postgres (ADR 0024).
- **The score never changes.** The attribution reads the stored probabilities and rank; if any is missing, there is none. `riffle_app` can insert it but not update it (the update grant stays on the `llm_*` columns).
- **One graph on the PR page** (`services/app/components/pr/attribution.tsx`, layout in `services/app/lib/attribution.ts`): every input is a node on an outer ring, coloured by group, with the 12 largest named outside the ring with leader lines; inputs flow into group hubs, hubs into the three outcomes (sized by probability), outcomes into the rank at the centre with its formula. Edge width is the size of the contribution, green raises the rank and red lowers it. Hover and focus show the numbers; a table under "Show the numbers" is the text alternative. Labels are at least 12 px at the main column's width, in light and dark. A payload that does not add up (tolerance 0.0001) is not drawn.
- **Plain words under the graph:** the AI summary when there is one (ADR 0034's opt-in, unchanged), otherwise one sentence built from the numbers, with no LLM (`plainSentence`).
- **The explainer's prompt includes the attribution** (`services/explainer/explainer/llm.py`): starting point, group totals, the top 12 inputs and the rest, in points (rank x 100). The summary is now 3 or 4 sentences that tell how the rank was built. ADR 0020's rule holds: every number in the answer must appear in the prompt, or nothing is stored. Model and switches are unchanged.

## Options not taken

| Option | Why not |
| --- | --- |
| Several charts (waterfall, bars per outcome, Sankey) | One picture of the whole path reads faster; the numbers table covers the detail |
| Store the SHAP values in log-odds and convert in the dashboard | Margins mean nothing to a reader, and the conversion needs the model's base values in the app |
| Linearise the softmax at the PR's own point | The parts would not add up to the stored probabilities; the remainder would be large for confident PRs |
| Store all 161 inputs as objects with values | About 10 times larger per row, and it would put the model's inputs in Postgres (ADR 0024) |
| KernelSHAP over the whole blend | Slow and approximate (ADR 0034); the `blend` part shows what the other members add instead |
| Let the LLM write the fallback sentence too | The LLM is opt-in; with it off there must still be plain words, from the numbers alone |

## Consequences

- **Scorer:** a 64-step softmax per explained score on top of TreeSHAP, in the same pool and timeout; rows grow by a few kilobytes.
- **Contracts:** `explanation` 1.1 adds the optional `attribution`; `contracts/REFERENCE.md`, `contracts/flat_keys.json` and `docs/contracts.md` updated.
- **Infra:** one migration, listed in `infra/k8s/platform/db-migrate/kustomization.yaml`. Rows written before it have no attribution, and the page shows only their reasons.
- **Dashboard:** the PR page's explain panel shows the graph, the plain words and the reasons; nothing else on the page changes.
- **Invariants:** the LLM stays off the scoring path, and off by default; nothing new leaves the installation; scores are unchanged and point in time; nothing goes to GitHub.
- **It still explains one member.** The `blend` part shows how much the rest of the model adds, but not which inputs drive it.

## Revisit if

- The `blend` part is often larger than the largest input, so the picture mostly shows the member and not the score.
- The model gains or loses enough inputs that the 20 stored and 12 named no longer cover most of the rank.
- Rows with attribution make the `explanations` table a noticeable share of Postgres storage.

## Open

- Whether maintainers read the graph correctly without help; no user testing yet.
- Wording for inputs that still show their raw name as label.
