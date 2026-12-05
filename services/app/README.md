# app (TypeScript)

The Next.js dashboard and the installation worker of the GitHub App: sign-in, the queue UI and
installation events. The check run with each PR's band is posted by
[`services/app-github`](../app-github) (Python), which reads `score-results`.

Reads `ScoreResult` (`contracts/score_result.schema.json`). A result with a null `explanation`
renders without one; it is still a valid rank.

Riffle reorders the queue. This service never merges a PR, never approves one and never removes one
from review: no page offers such an action, and every dashboard query runs in a read-only
transaction.

Next.js 16 (App Router), React 19, Tailwind 4, Bun. This Next.js differs from older versions: read
`node_modules/next/dist/docs/` before adding code (for example, `params` and `cookies()` are
promises, and `middleware` is now `proxy`).

## What runs from this folder

One image, two deployments in `riffle-serving`:

| Deployment | Command | What it does |
| --- | --- | --- |
| `app-dashboard` (`infra/k8s/apps/staging/25-app-dashboard.yaml`) | `node server.js` (port 3000) | The dashboard under `/app`: GitHub sign-in, org switcher, ranked queue, PR history, onboarding |
| `app-installations` (`infra/k8s/apps/staging/28-app-installations.yaml`, service account `app-github`) | `node worker.mjs` | Reads `installation-events` and keeps the `tenants` and `repos` rows in step with GitHub |

Check runs come from `services/app-github`; PR comments are not built yet.

## Pages

All under the base path `/app` (the Gateway routes `/app` here unchanged).

| Path | |
| --- | --- |
| `/app` | Sign in; then the account list (straight to the queue when there is only one), or "install the App" when there is none |
| `/app/i/<installation id>` | The queue: the latest score of each open PR, highest `rank_score` first, one list per `rank_mode` (scores of different modes are not comparable); title, author, age, size, files and the head commit's CI state from GitHub (one GraphQL call), band, the three outcome probabilities as one bar (with their numbers on wide screens), the rank with how it was computed on hover. Filters by repository and band (links, no client script). Unranked PRs follow with their reason (fail open) |
| `/app/i/<id>/<owner>/<repo>/pull/<n>` | One PR: title, author, branches and size from GitHub; how its rank and band were computed (the scorer's rule with this score's numbers, the band against the repo's other PRs, the model); the files changed as a highlighted diff; CI on the head commit; the services' activity from Loki; the score history |
| `/app/i/<id>/repos` | The installation's repositories and how much was scored in each, with each one's history backfill (ADR 0040, `repo_backfills`): queued, retrying (with the attempt's error), running, done (closed PRs added and open PRs rescored; a count not recorded is left out, never shown as 0) or failed (a short error), and when. A repository with no backfill row shows nothing more. If that read fails, the list renders without it |
| `/app/i/<id>/settings` | The installation's settings (ADR 0036): ranking mode, band cut-offs, scored PRs before bands start, each repository on or off (searchable), the AI summary opt-in, the plan (read-only) and the installation. A live preview recomputes the open PRs' bands under the form's values. The Model section (ADR 0039) shows which model ranks each repository and its daily health (`model_health`), and edits the repo models' lifecycle (`org_rules` `model.lifecycle`, Pro only) and drift monitoring (`org_config` `monitoring.drift`). Each repository has a "Retrain now" button (ADR 0043, see below). Admins save; everyone else sees it read-only (see "Who may change settings") |
| `/app/setup` | The GitHub App's Setup URL: after an install, refreshes the user's installations and opens the new one |
| `/app/auth/login`, `/callback`, `/refresh`, `/logout` | GitHub sign-in (OAuth of the GitHub App), listing installations again, sign-out (POST) |
| `/app/healthz`, `/app/readyz` | Probes and the load balancer's health check; never touch the database |

"Open" PR: nothing records PR state yet (`outcome-events` are not published), so the queue shows PRs
scored in the last 60 days that have no `closed_at` in the tenant's own `mined_prs` row.

Plans (`tenants.plan`, entitlements in the view `plan_entitlements`, `infra/db/README.md`): the
header shows the account's plan ("Free" or "Pro") beside the org switcher. On free, when the
installation has more repositories than the plan ranks, the queue says "N of M repositories ranked
on Free"; PRs of the others are still listed, unranked with "Outside the free plan's 5
repositories". A PR's score history goes back `history_days` (free 30, pro 365). There is no
billing page; a plan is set by hand as an admin:
`UPDATE tenants SET plan = 'pro' WHERE tenant_id = '<installation id>'`.

Onboarding states on the queue page (`lib/onboarding.ts`): no `tenants` row yet ("setting up: being
registered"), a row but no scores ("waiting for the first pull request"), suspended, uninstalled
(30-day grace, ADR 0032).

## Who may see what

- Sign-in is the GitHub App's own OAuth (user-to-server token). `GET /user/installations` with that
  token lists exactly the installations of this App the user can access; those ids are the tenants
  they may open. Any other id is a 404.
- The session is one cookie, `riffle_session`, httpOnly, `SameSite=Lax`, path `/app`, `Secure` when
  `APP_BASE_URL` is https, sealed with AES-256-GCM under a key derived from `SESSION_KEY` (it holds the
  user's GitHub token, so it is encrypted, not only signed). It lasts 8 hours, like the token. The
  OAuth `state` is checked against a 10-minute cookie.
- Postgres access goes only through `withTenant` (`lib/db.ts`): a transaction that first runs
  `SELECT set_config('app.tenant_id', $1, true)`, the bind-parameter form of
  `SET LOCAL app.tenant_id = ...`, so row-level security (ADR 0025) limits every query to that tenant
  and the setting ends with the transaction. A malformed tenant id is refused before a connection is
  taken.

## Who may change settings

Anyone who can see an installation sees its Settings page. Saving needs the account's admin, as GitHub
says with the user's own token, checked when the page renders and again inside the Server Action:

| Account | Who may save | Check |
| --- | --- | --- |
| Personal (`User`) | The account itself | The signed-in login equals the account login |
| Organisation | An organisation owner | `GET /user/memberships/orgs/{org}`: `state: active`, `role: admin` |

The organisation check needs the GitHub App's organisation permission **Members: read**. Without it
GitHub answers 403, and the page is read-only with a note saying so (nobody is let in on a failed check).

`saveSettings` (`app/i/[installation]/settings/actions.ts`) is a Server Action: a POST that Next.js
accepts only when its `Origin` matches the host (its CSRF check), with the `SameSite=Lax` session
cookie. It checks the session, that the user can see the installation, the admin check above and every
value (`lib/settings-model.ts`, whose bounds and defaults a test compares with
`contracts/org_config.schema.json`), then writes in one `withTenant` transaction
(`lib/settings.ts`): the `org_config` document to `tenant_settings`, `tenants.ai_review`, and
`repos.enabled` of the repositories the form listed. The scorer applies them within
`SETTINGS_CACHE_SECONDS` (60). Settings never change what the model sees; a repository turned off is
still scored and listed, unranked with `repo_disabled`.

The Model section (ADR 0039) is saved by the same action. `lib/model-settings.ts` checks its values
(a test compares them with `contracts/org_rules.schema.json` and `org_config.schema.json`).
`model.lifecycle` is merged into `tenant_settings.rules` and `monitoring.drift` into `config`;
keys the page does not edit are kept. On Free (`plan_entitlements.repo_model` false) the lifecycle
controls are disabled and a posted lifecycle block is dropped. The jobs that act on them are
`model-health`, `promote-models` and `retrain-models` (`infra/k8s/platform/training`, ADR 0037).

"Retrain now" (ADR 0043): each repository's row in the Model section has a Retrain button. It calls the
Server Action `retrainNow` (`app/i/[installation]/settings/retrain-action.ts`), which checks the session, the
installation, the admin check above and the plan (`plan_entitlements.repo_model`, Pro), then inserts a
`pending` row in `retrain_requests` (`lib/retrain.ts`). Limits: one open (`pending` or `running`) request
per repository (also a unique index), at most 5 per installation in 24 hours, and only repositories Riffle
knows. A `retrain-requests` Job (started by the hourly `retrain-dispatch`, ADR 0045) takes it within the hour and trains the repository's own model
with reason `manual`; the row ends `done` (with the version registered), `failed` or `refused`, and the button
shows that state. A new version is registered without an alias: `promote-models` still decides the next
morning whether it serves. The dashboard can only insert and read requests; moving them along needs the
trainer's role. If the requests cannot be read, the section shows no button.

Behind a proxy that rewrites the `Host` header, set `serverActions.allowedOrigins` in
`next.config.mjs`. The Gateway passes it through unchanged, so nothing is needed in staging.

## What the dashboard reads from GitHub and Loki

GitHub calls use the signed-in user's own token (the GitHub App's user-to-server token). It lives
only in the sealed session cookie and is used on the server; the browser never sees it, and the App's
private key is never used by the dashboard. The token and the session both last 8 hours, so a valid
session always has a live token; a token GitHub revoked earlier shows "sign out and in again".
GitHub limits each call to what both the user and the App may read, so the App needs these
**read** permissions: Pull requests (PR, files, queue titles), Checks and Commit statuses (CI panel),
Metadata, and the organisation permission Members (read) for the Settings page's admin check. A missing permission shows in its panel ("cannot read checks here yet"), never as an error page.

| Panel | Source |
| --- | --- |
| PR header, files changed | `GET /repos/{o}/{r}/pulls/{n}`, `/pulls/{n}/files` (up to 300 files; a file shows at most 400 diff lines and the page 3000, the rest links to GitHub; `lib/diff.ts`) |
| Checks | `GET /repos/{o}/{r}/commits/{sha}/check-runs` and `/status` on the head commit; Riffle's own check run first (`lib/checks.ts`) |
| Queue titles, sizes, CI | One GraphQL query with an alias per PR (`lib/pulls.ts` `prMeta`); the CI column is the head commit's `statusCheckRollup`, null without Checks read |
| Activity | Loki `query_range`, `{namespace=~"riffle-.*"} \|= "<delivery id>"` for the PR's newest 10 deliveries over 7 days; the services' JSON lines become steps (`lib/activity.ts`). `LOKI_URL` unset or Loki down: "activity unavailable" |
| How the score was computed | The scorer's rule restated in `lib/explain.ts` (change it with `services/scorer/scorer/ranking.py`), and the repo's other scores read like the scorer's `RECENT` query |

The explanation slot is `components/explanation-slot.tsx` (ADRs 0034 and 0035): it reads the
score's row of `explanations` (`lib/explanations.ts`) and shows, in the PR page's explain panel:
the attribution graph (`components/pr/attribution.tsx`, layout in `lib/attribution.ts`), one radial
diagram from every input through its group and the three outcomes to the rank, with the 12 largest
inputs named and a "Show the numbers" table as its text alternative; under it, one sentence built
from the numbers, or the AI summary once someone asked for it; then the top reasons.

The AI summary is on demand (ADR 0038). When the installation opted in (`tenants.ai_review`, the
Settings page's "AI summary"), the summary box has an "Ask AI" button (`components/pr/ask-ai.tsx`).
It calls the server action `askAi` (`app/i/[installation]/ask-ai-action.ts`), which checks the
session and that the user can see the installation, then calls the explainer's `POST /explain` at
`EXPLAINER_URL` (`lib/explainer.ts`) and waits for it, up to `EXPLAINER_TIMEOUT_SECONDS` (default
120). On success the page refreshes and shows the stored summary with a "Regenerate" button; a
refusal (hourly limit, no usable answer, explainer down) is shown under the button. With
`ai_review` off there is no button and no AI text, even if a summary was stored earlier. Nothing is
sent to an LLM unless someone clicks. A score
without an attribution (older rows) shows only its reasons, and a score without a row shows a
placeholder. An attribution that does not add up to the stored score is not drawn.

## Install and uninstall

GitHub sends `installation` and `installation_repositories` webhooks to intake, which verifies them
and publishes an `InstallationEvent` on `installation-events` (`contracts/installation_event.schema.json`).
The `app-installations` worker (`worker/`) reads subscription `app-installation-events`:

| Event | Rows |
| --- | --- |
| `created` | tenant `active`; `repos` exactly the listed repositories (a reinstall inside the grace period makes a `deleting` tenant active again) |
| `deleted` | tenant `deleting`; nothing is destroyed |
| `suspend` / `unsuspend` | tenant `suspended` / `active` |
| `new_permissions_accepted` | tenant made if missing, status unchanged |
| `added` / `removed` | repos added / removed |

ADR 0032 puts these steps in Argo Workflows (`tenant-install`, `tenant-uninstall`), started by this
service. That engine is not installed yet, so for now the worker applies the tenant-row step itself.
Each step is idempotent and keyed on the installation id; when the workflow lands, `applyEvent`
becomes its first step and the worker submits the workflow instead. Until then nothing deletes a
tenant's data after the 30-day grace period, makes its data key, or starts the backfill.

The worker talks to Pub/Sub over the REST API (metadata-server token, Workload Identity), so it
bundles to one file. Messages of one installation share an ordering key; after a failure the rest of
that installation's batch is handed back, so its events never apply out of order. A message that
keeps failing goes to the dead-letter topic after 5 attempts (`infra/pubsub/topics.json`).

## Configuration

| Variable | Used by | Source in the cluster |
| --- | --- | --- |
| `GITHUB_CLIENT_ID` | dashboard | `25-app-dashboard.yaml` env (not secret; the GitHub App's Client ID) |
| `GITHUB_CLIENT_SECRET` | dashboard | `app-dashboard-secrets` ← Secret Manager `riffle-staging-github-app-client-secret` |
| `SESSION_KEY` (32+ characters) | dashboard | `app-dashboard-secrets` ← `riffle-staging-dashboard-session-key` |
| `APP_BASE_URL` | dashboard | env: public address of `/app`, e.g. `http://<load balancer IP>/app`. Required in production; the OAuth callback is `<APP_BASE_URL>/auth/callback` |
| `GITHUB_APP_SLUG` | dashboard | env: the App's public link name, for "Install the App" |
| `GITHUB_URL`, `GITHUB_API_URL` | dashboard | default `https://github.com`, `https://api.github.com` |
| `LOKI_URL` | dashboard | env: `http://loki.observability.svc:3100`; unset, the PR page shows "activity unavailable" |
| `EXPLAINER_URL` | dashboard | env: `http://explainer.riffle-serving.svc.cluster.local:8080`; "Ask AI" calls `POST {EXPLAINER_URL}/explain`. Unset, the button says the AI summary is not set up |
| `EXPLAINER_TIMEOUT_SECONDS` | dashboard | env, default `120`: how long "Ask AI" waits; keep it under the Gateway's `timeoutSec` for app-dashboard (150) |
| `DB_HOST`, `DB_PORT`, `DB_USER` | both | the chart (`cloudSql.enabled`): `127.0.0.1:5432`, `riffle-staging-<name>@riffle-infra-platform.iam` |
| `DB_NAME` | both | `riffle-platform-settings` |
| `DB_PASSWORD`, `DB_SSLMODE`, `DB_POOL_MAX` | both | empty in the cluster (IAM login); `require` for TLS; default 5 |
| `PUBSUB_PROJECT_ID`, `SUBSCRIPTION_APP_INSTALLATION_EVENTS` | worker | `riffle-platform-settings` |
| `PUBSUB_EMULATOR_HOST` | worker | unset (set it to use the emulator) |

The GitHub App's settings must have: Callback URL `<APP_BASE_URL>/auth/callback`, Setup URL
`<APP_BASE_URL>/setup` ("Redirect on update" on), and "Expire user authorization tokens" on.

## Develop, test, build

```bash
bun install --frozen-lockfile
bun test                                   # unit tests; the Postgres tests skip themselves
docker run -d --name pg -e POSTGRES_PASSWORD=pw -p 5432:5432 postgres:17
APP_TEST_DATABASE_URL=postgresql://postgres:pw@localhost:5432/postgres bun test   # also on Postgres (drops its public schema)
bun run build                              # next build (typecheck included) and the worker bundle, dist/worker.mjs
bun dev                                    # http://localhost:3000/app; set the variables above (DB_* to a riffle_app login)
```

CI: job `app` in `.github/workflows/ci.yml` (the tests on Postgres, then the build). Image:
`.github/workflows/images.yml` builds `app` from this folder and, on `main`, pushes
`…/app:sha-<commit>`; put that tag in both Argo CD applications.

| Folder | |
| --- | --- |
| `app/` | Pages and route handlers (App Router) |
| `components/` | The page frame (a sidebar from `lg`, a top bar with tabs below it; the content column is fluid), the org switcher, small UI pieces, the brand mark (a copy of the site's; the brand gradient is used only for the mark, the PR header's top rule and the rank tile) |
| `lib/` | `db.ts` (tenant transactions), `queries.ts`, `ranking.ts` (queue order), `settings.ts` and `settings-model.ts` (Settings: storage, admin check, checks, preview), `model-settings.ts`, `model-status.ts` and `retrain.ts` (the Model section and "Retrain now"), `backfill.ts` (backfill states), `session.ts`, `github.ts`, `auth.ts`, `onboarding.ts` |
| `worker/` | The installation worker and its Pub/Sub client |
| `tests/` | `bun test` |

## Not built yet

- Teams and roles inside Riffle: every user who can see an installation on GitHub sees its whole queue.
- Billing (plans are set by hand, see above). Of `org_config`, only the keys on the Settings page are
  per-installation; the rest still come from defaults (no config compiler reads `.github/riffle.yml`).
- An audit log of settings changes: only the last save is kept (`updated_by`, `updated_at`).
- PR comments.
- The tenant workflow on Argo Workflows (ADR 0032): deletion after the grace period, data keys, backfill.
- Metrics (`/metrics`) and traces.
