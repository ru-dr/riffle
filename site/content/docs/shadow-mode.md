Shadow mode lets Riffle score, rank and learn from pull requests without
posting anything on them. It is the safe way to try Riffle before it touches
anyone's review queue.

## The three modes

`mode` is a setting (`contracts/org_config.schema.json`, default `active`):

| `mode` | Scores and ranks | Posts to GitHub (check run, comment) | Dashboard |
| --- | --- | --- | --- |
| `active` | Yes | Yes | Ranks every PR |
| `shadow` | Yes; stores, logs and learns exactly as `active` | No | Ranks every PR, with a "Shadow mode" notice |
| `off` | No: each new PR is stored unranked with `mode_off` | No | Lists PRs unranked, with a "Riffle is off" notice |

Like every setting, the mode never changes what the model sees.

## Setting it

- **For the whole account:** Settings, General, Mode (Active, Shadow or
  Off). Who may change settings is described in
  [Dashboard](/docs/architecture/dashboard).
- **In a file:** `mode: shadow` in the organisation's or a repository's
  `.github/riffle.yml`. A repository file can put one repository in shadow
  mode while the rest stay active. See
  [Configuration](/docs/configuration/overview).

The scorer merges the dashboard's value with the files for each repository,
like the ranking settings, and applies a change within a minute. Settings it
cannot read count as `active`.

## What happens in each mode

- **Shadow.** The scorer ranks the pull request and stores and publishes the
  result as usual, with `mode: shadow` on the score result. `app-github` then
  posts nothing: no check run and no comment, even when the comment is turned
  on. The score log, the outcomes and retraining work as in active mode.
- **Off.** The scorer stores the pull request unranked with `mode_off`, before
  any model runs, so it is still listed and nothing is hidden. Nothing is
  posted to GitHub. A repository whose PRs are all `mode_off` does not count
  toward the free plan's five ranked repositories.
- **Moving between modes.** A check run or comment posted earlier in active
  mode is left as it is. Earlier ranks stay as they were.

The notice on the queue and the tag on a pull request's page follow the
account's mode from the Settings page; a repository put in shadow mode by its
own `riffle.yml` gets no notice.

## Other ways to keep Riffle quiet

| Option | What happens |
| --- | --- |
| Turn a repository off on the Settings page | Its pull requests are listed unranked with `repo_disabled` and not run through the model. In active mode the check run is still posted, saying ranking is turned off |
| Leave the App off a repository | GitHub lets an installation cover selected repositories only. Riffle receives no events for the others, so it neither scores nor posts there |

## Evaluating Riffle in shadow mode

- **The history backfill.** A newly enabled repository's recent history is
  mined (see [History backfill](/docs/architecture/backfill)), so its pull
  requests have history to be scored against from the start.
- **The model status.** Once outcomes arrive, the Repositories page shows
  each repository's live skill and drift (see
  [Holdout and lift](/docs/concepts/holdout-and-lift)).

The check run is always neutral, so even in active mode it never blocks a
merge.
