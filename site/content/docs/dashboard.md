The dashboard is where people see the ranked queue. It lives under `/app`,
and is one image deployed twice: `app-dashboard` serves the pages, and
`app-installations` keeps the `tenants` and `repos` rows in step with
GitHub's installation events.

Riffle reorders the queue. The dashboard never merges, approves or hides a
pull request: no page offers such an action, and every query runs in a
read-only transaction.

## Pages

| Page | What it shows |
| --- | --- |
| Sign in | GitHub sign-in through the App's own OAuth; then the installations you can access, or "install the App" |
| Queue | The latest ranking of each open PR, highest rank first, one list per ranking mode; band, the outcome bar (its three probabilities on hover), CI state, size and age. Filters by repository and band. Unranked PRs follow with their reason |
| Pull request | How the rank and band were computed, the attribution waterfall and top reasons, the AI summary when asked for, the diff, CI, the services' log activity for this PR, and the rank history. The header leads with the band and a one-line meaning |
| Repositories | The installation's repositories: ranking on or off, how much was ranked in each, each one's [history backfill](/docs/architecture/backfill) (queued, running, done with how many PRs, or failed with the error), which model serves it (own or global), its health (live and validation skill, drift), its last and next retrain, and a "Retrain now" button. The link to manage repository access on GitHub is here |
| Settings | Mode (active; shadow: nothing posted to GitHub; or off), ranking mode, band shares, scored PRs before bands start, each repository on or off, the AI summary opt-in, and what the plan allows. A live preview recomputes the open PRs' bands. The retraining, promotion, rollback and drift thresholds sit in a collapsed "Advanced: model lifecycle" section |

## Who may see and change what

- **See:** GitHub decides. The dashboard lists exactly the installations of
  this App the signed-in user can access; any other installation is a 404.
  Every database query runs as that installation, under row-level security.
- **Change settings:** the account itself for a personal account, an
  organisation owner for an organisation. GitHub is asked with the user's own
  token when the page renders and again when saving. If GitHub cannot say,
  the page is read-only.
- **Settings never change what the model sees.** They change the order and
  the bands only. A repository turned off is still scored and listed,
  unranked with `repo_disabled`. In shadow mode the queue and PR pages
  show every rank with a notice that nothing is posted to GitHub; when
  Riffle is off, PRs are listed unranked with `mode_off`. The scorer
  applies a change within a minute.

The session is one encrypted cookie holding the user's GitHub token, which
lasts eight hours. The App's private key is never used by the dashboard.

## Plans

Each installation is on `free` or `pro`. Free ranks five of its enabled
repositories with the global model and shows 30 days of score history; pro
ranks every repository, uses a repository's own model when one is
registered (and can ask for one to be retrained now), and shows 365 days.
PRs of repositories outside the plan are still listed, unranked. Riffle has
no billing: the account itself, or an org admin, switches between Free and
Pro in the dashboard's installation menu (marked "test only, no billing").

## Installing and uninstalling

| GitHub event | What changes |
| --- | --- |
| Installed | The tenant is made active, with exactly the repositories listed |
| Uninstalled | The tenant is marked `deleting`; nothing is destroyed |
| Suspended, unsuspended | The tenant's status follows |
| Repositories added or removed | The `repos` rows follow |

Deleting a tenant's data after the 30-day grace period is not automated
yet.

## Limits

- There are no PR comments, teams or roles inside Riffle, no audit log of
  settings changes, and no metrics for the dashboard itself.
- Of the organisation configuration, only the keys on the Settings page are
  per installation; the rest use their defaults.

The full reference, including every setting and the GitHub permissions the
dashboard needs, is `services/app/README.md`.
