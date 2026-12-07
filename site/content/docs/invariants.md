These are not preferences. Breaking one is a bug even if the tests pass.

| # | Invariant | What it means |
| --- | --- | --- |
| 01 | Idempotent scoring | The same delivery ID must never produce two scores |
| 02 | Version pinning | One `model_version` per request; a request never mixes two models |
| 03 | Point-in-time scoring | Features and history use only what was known when the PR opened |
| 04 | Tenant fairness | One monorepo pushing 500 PRs an hour must not starve a small team |
| 05 | Training backpressure | Bounded job pool; excess requests queue or defer, never run |
| 06 | Fail open, not closed | If scoring fails, the PR still appears, unranked and flagged |
| 07 | Explanation is optional | The explainer's failure degrades quality only; the LLM is never on the correctness path: a failed answer never blocks scoring |
| 08 | Nothing leaves by default | Code, diffs and identities stay in the installation unless someone opts in |
| 09 | Nothing is merged or hidden | Riffle never merges, auto-approves or hides a PR |

## How each one is held

**Idempotent scoring.** `delivery_id`, GitHub's `X-GitHub-Delivery` header,
is the key end to end. Intake claims each delivery in Redis before
publishing; the scorer's `score_results` table is keyed on it and
append-only, and a redelivered message republishes the stored result instead
of scoring again. The check run on GitHub is updated, never duplicated, and
the optional comment is edited in place.

**Version pinning.** The scorer swaps a new champion model in whole, and a
request keeps the model it started with. `model_version`
(`<model>/<version>/<bundle>`) and the miner version are stored with every
score.

**Point-in-time scoring.** The pr-miner mines the PR at the event's head
commit against where it forked, and the scorer's history counts only pull
requests that closed before this one opened.

**Tenant fairness.** The scorer and the pr-miner work on at most a set number
of one tenant's messages at once, and a tenant over its share waits. Queues
keep one PR's and one installation's events in order, and GitHub rate limits
pause only the installation that hit them.

**Training backpressure.** Every training Job goes through one Kueue queue
with a fixed CPU and memory quota. Scheduled retrains run one at a time. That
bound is a product invariant, not a cost setting.

**Fail open.** A pull request is never lost because scoring failed: it is
stored and shown unranked, with a reason, and (in active mode) gets a
neutral check run that says why. Settings or plans that cannot be read fall back to defaults.

**Explanation is optional.** Reasons are written after the score is stored
and published, with a two-second limit, and never change it. The AI summary is
written only when someone asks. `explanation` on a score stays null.

**Nothing leaves by default.** The LLM has three switches; the two that
allow sending anything (`LLM_ENABLED` and the installation's opt-in) are off
by default. The
pr-miner publishes only the row, never a diff. External enrichment (diffs to an
LLM, dependency changes to OSV.dev) runs only for an account whose owner turned
it on, and a failed call never blocks scoring: the git-only model scores that
PR. The score log is encrypted with
each tenant's own key.

**Nothing is merged or hidden.** The check run's conclusion is always
neutral. The dashboard's queries run in read-only transactions, and a
repository turned off or outside the plan, or an account in off mode, is
still listed.
