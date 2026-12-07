# 0051: The AI summary gives no verdict on the PR and opens with its band

- **Date:** 2026-12-07
- **Status:** Accepted
- **Owners:** #9 Inference, #8 GitHub App (dashboard)

## Context

The explainer's optional AI summary rephrases a score's reasons on request (ADR 0034, ADR 0038), under ADR 0020's narration rules: only the given input, and every number in the answer must appear in it. Summaries sometimes called a PR "safe to merge" or "low risk". Riffle never approves a PR, and such a sentence reads as an approval; it also contradicted the band the PR was in.

## Decision

- An answer whose summary or checklist gives a verdict on the PR ("safe to merge", "low risk", "harmless", "approve" and similar, `VERDICT` in `services/explainer/explainer/llm.py`) is not stored, like an answer with an ungrounded number.
- The prompt gives the PR's band (`score_results.rank_band`), and the summary opens with it.

## Options not taken

| Option | Why not |
| --- | --- |
| Rewrite the verdict out of the answer | Editing model output silently changes what it said; not storing it is the existing rule for bad answers |
| Rely on the prompt alone | Models do not always follow it; a check is what holds the rule |

## Consequences

- Some answers that were stored before are now refused, so "Ask AI" gives no summary more often; the reasons still show.
- Riffle still never merges, approves or hides a PR, and nothing new is posted to GitHub.

## Revisit if

- The check refuses many answers that give no verdict (false matches).
