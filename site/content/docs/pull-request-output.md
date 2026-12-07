On GitHub, Riffle shows one thing: a neutral check run with the pull
request's band. The score, the chances and the reasons stay on the dashboard.
Comments, labels and commands are declared in the settings contract but not
built.

| Output | Status |
| --- | --- |
| Check run named **Riffle** | Built (`services/app-github`) |
| Comment | Not built |
| Labels | Not built |
| `/riffle` commands | Not built |
| Quiet authors and title keywords | Not built |

## The check run

`services/app-github` reads each score result and posts one check run named
**Riffle** on the pull request's head commit.

| Result | Title | Conclusion |
| --- | --- | --- |
| Ranked | `Review queue band: Senior review recommended`, `Review first` or `Standard` | Neutral |
| Unranked | `Not ranked`, with the reason and that the pull request stays in the queue | Neutral |

For a ranked pull request the summary names the band, the ranking mode, the
commit and the model version; for an unranked one, the reason and the commit.
Both end by saying that Riffle only orders the review queue and never blocks,
approves or merges. The conclusion is always neutral, so the check can never
block a merge. A redelivered result rewrites the same check; an older result
never replaces a newer one. Without the App's Checks write permission, no
check appears. See [GitHub App](/docs/integrations/github) for the
permissions.

The unranked reasons are:

| Reason | Shown as |
| --- | --- |
| `not_outside_contributor` | Riffle ranks pull requests from outside contributors; this one is from a maintainer or a bot |
| `repo_disabled` | Ranking is turned off for this repository in Riffle's settings |
| `plan_limit` | The free plan ranks up to five repositories; this one is outside that limit |
| `model_unavailable` | No model was available when the pull request was scored |
| `scoring_failed` | Scoring failed for this commit |
| `invalid_input` | The pull request's data could not be read for scoring |

## What never appears on a pull request

The score, any probability, the reasons, the AI summary and the evidence are
not shown on GitHub. They are on the pull request's dashboard page, for the
people who can see the installation. A decision record on the dev branch
(ADR 0020, proposed) makes this fixed rather than a setting: on GitHub,
Riffle shows the rank only.

## Comments

`pr_output` in `contracts/org_config.schema.json` declares a comment
(`post_comment`, `update_existing_comment`, `bands_with_comment`, `collapse`,
and caps under `limits.max_comments_per_hour`). Nothing posts one: the App's
Pull requests permission is read-only. The same ADR 0020 proposes that a
comment, when built, carry only the pull request's place in the queue, when
that was last updated, and a link to its dashboard page; the keys it proposes
for that are not in the schema yet.

Some 5.x keys predate that decision and are not to be used on GitHub:
`pr_output.show_score`, `show_top_factors`, `show_component` and `evidence`.

## Labels and label prefixes

Declared, not built:

| Key | Default |
| --- | --- |
| `pr_output.apply_labels` | `true` |
| `organization.label_prefix` | `riffle` |
| `pr_output.labels.review_first` | `review first` |
| `pr_output.labels.standard` | `standard` |
| `pr_output.labels.senior_recommended` | `senior recommended` |
| `pr_output.labels.override` | `wrong route` |
| `size.apply_label` | `true` |
| `authors.ai_agent_label` | `ai-authored` |

The full label is the prefix followed by the text, capped at 50 characters by
a code check. Applying labels would need a write permission the App does not
ask for today.

## Commands reviewers can post

The schema declares `/riffle rescore`, `/riffle band <band> <reason>` and
`/riffle explain`, with `commands.prefix` (default `/riffle`),
`commands.override` (who may change a band) and `commands.disable_label`
(default `riffle:disabled`). None of this is built: the App does not subscribe
to comment events, so a comment never reaches Riffle. A pull request is
rescored on its next push.

## Quiet authors and skipped pull requests

`scope.quiet_authors` (default `dependabot[bot]`, `renovate[bot]`,
`github-actions[bot]`) and `scope.quiet_title_keywords` (default `WIP`,
`DO NOT MERGE`) are to keep Riffle's comment and label off those pull
requests while still scoring them. They are not read today.

What is built is narrower: the model covers outside contributors only, so a
pull request from a bot or a confirmed maintainer is stored and listed
unranked, with `not_outside_contributor`, and its check run says why. Nothing
is hidden, and every pull request still gets a check run.
