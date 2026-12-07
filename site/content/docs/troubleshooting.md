Start from one delivery ID. Every service logs it, so in Grafana (Explore,
Loki) `{namespace=~"riffle-.*"} | delivery_id="<id>"` shows one pull
request's whole path. The dashboard's PR page shows the same lines as
"Activity". The full runbooks are in the
[handbook](https://github.com/ru-dr/riffle/blob/main/docs/handbook.md#runbooks).

## Pull requests not scored

1. **Did GitHub deliver it?** The App's "Recent Deliveries" page. A 401 is a
   wrong webhook secret, a 403 is the firewall (the caller is not one of
   GitHub's hook addresses), a 503 means the queue could not take it.
   Redeliver from the same page.
2. **Did the pr-miner publish it?** Its result metric says why not: an action
   it does not mine, a closed or deleted PR, GitHub unreachable three times,
   or a row that broke its contract (a bug).
3. **Did the scorer log `scored`?** If not, check its backlog and whether it
   is ready: it waits for its first model check before it pulls messages.
4. A message that failed five times is kept on its dead-letter topic for
   seven days.

## Pull requests unranked

The dashboard says why, and so does the check run in active mode:

| Reason | What to do |
| --- | --- |
| `model_unavailable` | No model is registered as `@champion`, or the registry never answered |
| `invalid_input` | The row broke its contract, or was mined by a different major miner version than the model was trained on |
| `scoring_failed` | Usually the database could not be read for history |
| `plan_limit` | The free plan ranks five repositories. Expected |
| `repo_disabled` | Turned off on the Settings page. Expected |
| `mode_off` | Riffle is off for the account (Settings, General, Mode) or in a `.github/riffle.yml`. Expected; nothing is posted to GitHub |
| `not_outside_contributor` | A bot or a maintainer: the model is for outside contributors. Expected |

## Every pull request is Standard

Bands start once a repository has 20 scored PRs (the setting
`min_scored_prs`) in the same ranking mode in the last 90 days. Changing the
mode starts the count again.

## Webhooks retried or duplicated

Duplicates are harmless: intake answers `duplicate` for a delivery it has
already published, and the scorer stores one result per delivery ID. If
intake's Redis is down it publishes anyway, and the scorer catches the
duplicate.

## No check run on GitHub

The account or repository is in shadow or off mode (nothing is posted then),
the App lacks Checks write, the installation has not accepted that
permission, or the App was uninstalled. A rate limit pauses only that
installation's checks until GitHub's reset.

## No comment on GitHub

The comment is off by default (Settings, On GitHub), and only PRs in the
chosen bands get one. An installation made before the comment existed must
accept the App's Pull requests write permission on GitHub; until then
app-github logs the refusal and checks again hourly. app-github also needs
its database login (`DB_USER`, `DB_NAME`) to read the setting.

## Explanations missing

Reasons are written after the score, with a two-second limit, and only for
`merge_first` scores; a missing reason never affects the rank. "Ask AI"
says why it failed: turned off, not opted in, the hourly limit, or no usable
answer from the LLM.

## A repository ranking worse than FIFO

The daily health check measures each repository's drift and live skill
(see [Model lifecycle](/docs/architecture/model-lifecycle)). A repository's
own model that loses skill is rolled back automatically. Measuring lift
against FIFO with an unranked holdout is not built yet.
