Riffle is a GitHub App. GitHub sends it webhooks; it posts one check run per
pull request, and optionally one comment; and the dashboard reads pull requests with the signed-in user's
own token.

## Events

The App must subscribe to these events. Intake ignores everything else.

| Event | Used for |
| --- | --- |
| `pull_request` (opened, synchronize, reopened, ready_for_review, edited, labeled, closed) | Scoring a PR; its outcome when it closes or reopens |
| `check_suite` (completed) | CI on a PR's commit; CI on the default branch after a merge |
| `push` to the default branch | Finding reverts and hotfixes. Commit ids only, never their messages |
| `installation`, `installation_repositories` | Tenants and their repositories |

## Permissions

| Permission | Why |
| --- | --- |
| Pull requests: read and write | Read: the PR, its files and diff, for mining and for the dashboard. Write: the optional PR comment |
| Checks: read and write | Posting the Riffle check run; reading CI |
| Commit statuses: read | The CI panel on the dashboard |
| Contents: read | The pr-miner, the outcome labeller and the history backfill clone each repository and read its commits as the App |
| Metadata: read | Required by GitHub |
| Organisation members: read | The Settings page's check that the user is an organisation owner |

The App subscribes to the events above, and "Expire user authorization
tokens" is on. The [setup wizard](/docs/getting-started/quickstart) can
create the App for you through GitHub's manifest flow.

Each installation must accept a permission when it is added. Without
Checks write, no check run appears; without Pull requests write, no comment
appears (the check run is still posted); without Members read, the Settings
page is read-only. Installations made before the comment existed must accept
Pull requests write from the installation's settings on GitHub.

## The check run

One check run named **Riffle** on each PR's head commit:

| Result | Title | Conclusion |
| --- | --- | --- |
| Ranked | `Review queue band: Review first`, `Senior review recommended` or `Standard` | Neutral |
| Unranked | `Not ranked`, with the reason and that the PR stays in the queue | Neutral |

The conclusion is always neutral, so the check never blocks a merge. Only the
band is shown: the score, the probabilities and the reasons stay on the
dashboard. A later push gets a new check on its new head commit; a
redelivered or older result never brings an old band back.

## The comment

Off by default. An owner turns it on in Settings, On GitHub (stored as
`pr_output.post_comment` and `pr_output.bands_with_comment`). Then each PR in
a chosen band (by default Review first and Senior review) gets one comment
from the App:

- The band, when it was last updated and for which commit, and a link to the
  PR's page on the dashboard. Never the score, a probability, the reasons or
  the model: the comment is public on open-source repositories.
- One comment per PR, edited in place when the PR is rescored. A redelivered
  or older result never edits it.
- Removed when the PR moves to a band without a comment, or stops being ranked
  for a lasting reason (ranking off for the repository, outside the plan, a
  maintainer's PR). A passing failure (scoring failed, no model) leaves it as it
  is.

The check run's "Details" link opens the same dashboard page.

## Shadow and off modes

In [shadow or off mode](/docs/concepts/shadow-mode) Riffle posts nothing to
GitHub: no check run and no comment. A check run or comment posted earlier in
active mode is left as it is.

## Signing in

The dashboard uses the App's own OAuth (a user-to-server token), so GitHub
limits every call to what both the user and the App may read. The App's
settings need the callback URL `<APP_BASE_URL>/auth/callback`, the setup URL
`<APP_BASE_URL>/setup` with "Redirect on update" on, and "Expire user
authorization tokens" on.

## Webhook delivery

Intake answers inside ten seconds. GitHub does not redeliver a failed
delivery by itself; redeliver it from the App's "Recent Deliveries" page. Only
GitHub's published hook addresses may reach the webhook endpoint.

## Enterprise Server

Not tested. app-github and the dashboard take the GitHub API address as
a setting (`GITHUB_API_URL`), but nothing has been run against GitHub Enterprise Server.

The details are in `services/intake/README.md`, `services/app-github/README.md`
and `services/app/README.md`.
