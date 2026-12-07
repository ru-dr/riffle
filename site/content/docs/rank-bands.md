Every scored pull request lands in exactly one band. Bands are cut from the
repository's own score distribution by default, so "the top 5%" means the
same thing in a quiet repository as in a busy one.

| Band | Default share | Meaning for the reviewer |
| --- | --- | --- |
| `senior_recommended` | Top 5% | The top of the queue by the ranking mode: most likely to land under `merge_first` (the default), most likely to merge and then break under `risk_first`. Route to someone who knows the paths involved |
| `review_first` | Top 20% | Read before the rest of the queue |
| `standard` | Everything else | Normal review, in the usual order |

The settings reserve a further share of pull requests (`rank_bands.holdout_fraction`)
to be left **unranked**, in plain FIFO order, as a live holdout for measuring lift
and limiting feedback-loop bias. The scorer does not apply it yet; today lift is
measured offline. See [Holdout and lift](/docs/concepts/holdout-and-lift).

## Percentile or absolute

```yaml
# .github/riffle.yml
rank_bands:
  mode: percentile                     # default
  percentile:
    senior_recommended_top_fraction: 0.05
    review_first_top_fraction: 0.20    # matches the top-20% effort-aware recall metric
```

`absolute` mode is declared in the schema but not built: the scorer treats it
as an invalid setting and ranks with the defaults.

| Key | Allowed | Default |
| --- | --- | --- |
| `rank_bands.mode` | `percentile`, `absolute` | `percentile` |
| `rank_bands.holdout_fraction` | `0.02`–`0.1` | `0.05` |
| `rank_bands.tie_break` | ordered list of tie-break signals | `similar_pr_bad_rate`, `path_detection_lag_days` |

`rank_bands.percentile.window` and `rank_bands.tie_break` are declared but not
read by any service: each repository is ranked as a whole, with no tie-break.

## On the dashboard

An installation's owners can change the two percentile shares, and how many
scored pull requests a repository needs before bands start (`min_scored_prs`,
default 20), on the dashboard's Settings page, or set them in the
organisation's or a repository's `.github/riffle.yml`. A live preview shows what the
new cut-offs would make of the open pull requests. Until a repository has that
many other pull requests scored in the last 90 days, its pull requests are
`standard`. Settings take effect on the next score of each pull request.

## Floors

A floor would raise the minimum band for a path, whatever the score says
(declared, not built; no service reads `floors`):

```yaml
floors:
  paths:
    - { pattern: "src/auth/**", min_band: senior_recommended }
```

> **Proposed.** Band floors are specified but still awaiting a decision
> record before their defaults are final.

Every key is listed in the [configuration reference](/docs/configuration/reference).
