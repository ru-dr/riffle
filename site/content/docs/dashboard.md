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
| Queue | The latest ranking of each open PR, highest rank first, one list per ranking mode; band, the outcome bar (its three probabilities on hover), CI state, size and age. Filters by repository and band. Unranked PRs follow with their reason. Space on a row shows its top three reasons inline. A score made for an older commit than the PR's head on GitHub gets a "stale" tag. Before anything is scored, the page shows three first-run steps |
| Pull request | How the rank and band were computed, the attribution waterfall and top reasons, the AI summary when asked for, the diff, CI, the services' log activity for this PR, and the rank history. The header leads with the band and a one-line meaning, and a "stale" tag when GitHub has a newer commit |
| Repositories | The installation's repositories: ranking on or off, how much was ranked in each, each one's [history backfill](/docs/architecture/backfill) (queued, running, done with how many PRs, or failed with the error), which model serves it (own or global), its health (live and validation skill, drift), its last and next retrain, and a "Retrain now" button. The link to manage repository access on GitHub is here |
| Settings | In sections: General (mode: active, shadow or off; ranking order), Bands (band shares, scored PRs before bands start), Repositories (each on or off), AI review (the AI summary opt-in) and On GitHub (the optional band comment); and what the plan allows. The `.github/riffle.yml` files in force, and any that are invalid, are listed at the top. A live preview recomputes the open PRs' bands. The retraining, promotion, rollback and drift thresholds sit in a collapsed "Advanced: model lifecycle" section |

## Who may see and change what

- **See:** GitHub decides. The dashboard lists exactly the installations of
  this App the signed-in user can access; any other installation is a 404.
  Every database query runs as that installation, under row-level security.
- **Change settings:** the account itself for a personal account, an
  organisation owner for an organisation. GitHub is asked with the user's own
  token when the page renders and again when saving. If GitHub cannot say,
  the page is read-only.
- **Settings never change what the model sees.** They change the order and
  the bands only. A repository turned off is not scored, but its PRs are
  still listed, unranked with `repo_disabled` (ADR 0036). In shadow mode the queue and PR pages
  show every rank with a notice that nothing is posted to GitHub; when
  Riffle is off, PRs are listed unranked with `mode_off`. The scorer
  applies a change within a minute.

The session is one encrypted cookie holding the user's GitHub token, which
lasts eight hours. The App's private key is never used by the dashboard.

## The live queue

The queue updates while it is open. Every write that changes an
installation's open queue (a PR's first score, a later score, or a PR closing)
sends a Postgres notification with ids only, never PR content. Each dashboard
process holds one listening connection and passes the event over server-sent
events to the open queues of that installation, after the same access check
as the pages. The page then shows how many updates are waiting, with a "Show"
button, and re-reads the queue only when asked, keeping its filters, page and
search. If the stream fails it polls a count every minute, and it pauses
while the tab is hidden.

## Keyboard shortcuts

| Key | Does |
| --- | --- |
| `j`, `k` | Next or previous row in the queue; next or previous PR on a PR page |
| `Enter` | Open the focused PR |
| `o` | Open the focused PR on GitHub (on a PR page, that PR) |
| `/` | Search the queue |
| `[`, `]` | Previous or next page |
| `Space` | Show or hide the focused row's top three reasons |
| `?` | List the shortcuts |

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

An uninstalled tenant's data is deleted 30 days after the uninstall by the
daily `tenant-purge` job (ADR 0032, ADR 0049). See
[Data handling](/docs/security/data-handling).

## Not built yet

- There are no teams or roles inside Riffle, no audit log of settings
  changes, and no metrics for the dashboard itself.
- The scorer merges the Settings page with the organisation's and each
  repository's `.github/riffle.yml`, but it uses only the mode, the ranking
  order and the band keys from them; see
  [Configuration](/docs/configuration/overview). The comment setting is read
  from the Settings page only.

The full reference, including every setting and the GitHub permissions the
dashboard needs, is `services/app/README.md`.
