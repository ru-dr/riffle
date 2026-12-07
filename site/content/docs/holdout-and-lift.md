Riffle should be judged against the queue you would have had without it:
oldest first, or FIFO. This page says how that is measured today, and what
the settings reserve for measuring it live.

**The live holdout is not built.** `rank_bands.holdout_fraction` is declared
in the settings contract, but the scorer does not read it, so every pull
request it can rank is ranked. What exists today is an offline comparison
with FIFO before the global model is trained into service, and a daily check
of each model's skill on real outcomes.

## What the settings reserve

| Key | Allowed | Default | Meaning in the contract |
| --- | --- | --- | --- |
| `rank_bands.holdout_fraction` | `0.02`–`0.1` | `0.05` | Share of pull requests left unranked (FIFO) to measure lift and limit feedback-loop bias |

The key is in `contracts/org_config.schema.json`. The scorer's settings
reader (`services/scorer/scorer/settings.py`) takes only the ranking mode, the
two band shares and `rank_bands.min_scored_prs`. How a held-out pull request
would be chosen, marked or shown is not specified anywhere yet.

## Lift against FIFO, offline

The global model is evaluated with `pipelines/evaluation/eval_script.py` on
pull requests it was not trained on. A repository's own model is not: it is
checked only on its held-out skill (against the base rate), which must not
fall too far below its current champion's or the global champion's on the same
rows; there is no comparison with FIFO. The script's review-queue simulation
replays each test repository: at random moments it takes the pull requests that were open then,
orders them, and checks the order against what really happened. The model's
order is compared with these:

| Order | What it is |
| --- | --- |
| `oldest_first` | FIFO |
| `newest_first` | Most recent first |
| `random_order` | The average of several random orders |
| `pr_age_only` | Age alone, when training data on how long pull requests stay open is given |
| `heuristic` | A simple baseline's probabilities, when the file has them |

The checklist then tests, with a 95% range from resampling repositories,
whether the model's "likely to go nowhere" list beats PR age alone (or FIFO
when age curves are missing). The training gates
(`pipelines/training/outcome/model_gates.py`) report that check but do not
require it: on the small held-out set it fails as a statistical tie. They do
require that the model beats the base rate overall and in every main group.

## Recall at the top 20% of effort

Effort is the lines a reviewer reads. For each defect label (`label_bad`,
`label_revert`, `label_hotfix`, `label_szz_bug`, `label_ci_fail`,
`label_ci_fail_optional`), the evaluation reports:

| Metric | Meaning |
| --- | --- |
| `caught_at_20pct_effort` | Share of the labelled pull requests found when reviewing the highest-scored ones until 20% of all changed lines are read |
| `effort_score` | How many labelled pull requests are found per line read, going down the list: 1 is the best possible order, 0 the worst |

This is why `review_first_top_fraction` defaults to 20%. A lift figure in
these docs means this kind of offline, time-ordered result, never a number
from live repositories.

## Limiting feedback-loop bias

Once reviewers follow Riffle's order, the outcomes it later learns from are
shaped by that order. A share of pull requests kept in FIFO order would give
outcomes the ranking did not touch. That is the reason the holdout is
reserved; until it is built, nothing in Riffle corrects for this bias.

## Reading per-tenant quality over time

What is built is the daily health check (see
[Model lifecycle](/docs/architecture/model-lifecycle)). For each repository it
compares the serving model's predictions with outcomes already known:

| Measure | Meaning |
| --- | --- |
| Live skill | 1 minus the model's Brier score over the Brier score of the base rate of the same pull requests; above 0 beats the base rate |
| Live calibration error | How far the predicted chances are from what happened |
| Drift | PSI of the predicted outcomes and top inputs against the repository's own recent past |
| Status | `ok`, `warn`, `drift` or `insufficient_data` |

The Model section of the dashboard's Settings page shows these per
repository. A value that could not be measured shows as "not enough data",
never as 0. A repository's own model whose live skill falls too far below its
validation skill is rolled back automatically.

Live skill says whether the probabilities are right. It does not say whether
the queue order beat FIFO in that repository; only the holdout would.
