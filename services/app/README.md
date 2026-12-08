# app

The GitHub App's dashboard and its installation worker, in one image. The dashboard (Next.js) signs
users in with GitHub and shows each installation's PRs ranked from `score_results`, with how each
score was made; every read runs in a read-only transaction under the tenant's row-level security.
The worker reads `installation-events` from Pub/Sub and keeps the `tenants` and `repos` rows in step
with GitHub. As the App, it also reads each `.github/riffle.yml` (on install, and on pushes to the default branch
from `outcome-events`) into `repo_settings`; the scorer merges them at read time. Riffle never merges, approves or hides a PR: no page offers such an action.

Two processes run from the image:

| Process | Command | What it does |
| --- | --- | --- |
| Dashboard | `node server.js` (port 3000, base path `/app`) | Sign-in, ranked queue, PR pages, repositories, settings |
| Worker | `node worker.mjs` | Applies installation events to `tenants` and `repos`; reads `riffle.yml` files |

## Run locally

```bash
cd services/app
bun install --frozen-lockfile
export GITHUB_CLIENT_ID=Iv1.example GITHUB_CLIENT_SECRET=example-secret
export SESSION_KEY=$(openssl rand -hex 32)
export DB_HOST=127.0.0.1 DB_PORT=5432 DB_USER=riffle_app DB_NAME=riffle DB_PASSWORD=example
bun dev                          # http://localhost:3000/app
bun run build                    # next build (with typecheck) and the worker bundle, dist/worker.mjs
PUBSUB_PROJECT_ID=example-project SUBSCRIPTION_APP_INSTALLATION_EVENTS=app-installation-events \
  node dist/worker.mjs           # the worker; set PUBSUB_EMULATOR_HOST=localhost:8085 for the emulator
```

The GitHub App needs Callback URL `<APP_BASE_URL>/auth/callback`, Setup URL `<APP_BASE_URL>/setup`
and "Expire user authorization tokens" on; read permissions for Pull requests, Checks, Commit
statuses, Contents (for `riffle.yml`) and Metadata, and organisation Members (read) for the settings admin check.

## Test

```bash
cd services/app && bun test
APP_TEST_DATABASE_URL=postgresql://postgres:pw@localhost:5432/postgres bun test   # also on Postgres (drops its public schema)
```

## Who sees an account

Sign-in is GitHub's. The dashboard shows a person only their own personal account and the orgs they are an
active member of (`ownInstallations` in `lib/github.ts`). GitHub also lists an installation for anyone who can
reach one of its repositories, such as a collaborator on someone else's repo or an outside collaborator on an
org's. Those are dropped, so a collaborator never sees the other person's account or any of its repositories. If
GitHub cannot confirm an org membership, that org is hidden.

Several GitHub accounts can be signed in on one browser. "Add another account" in the account menu opens
GitHub's account picker (`prompt=select_account`), and the menu switches between the accounts (`POST
/auth/switch`). Each account keeps its own token and installations. "Sign out" signs out the account in use,
and another one takes over. At most five accounts fit in the cookie. Cookies from before this change (session
version 1) are refused, so everyone signs in once more.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `GITHUB_CLIENT_ID` | required | The GitHub App's OAuth client id |
| `GITHUB_CLIENT_SECRET` | required | The GitHub App's OAuth client secret |
| `SESSION_KEY` | required | At least 32 characters; seals the session cookie (AES-256-GCM) |
| `APP_BASE_URL` | `http://localhost:3000/app` outside production; required in production | Public address of the dashboard, e.g. `https://riffle.example.com/app` |
| `GITHUB_APP_SLUG` | empty | The App's URL name, for the "Install the App" and "Manage repositories on GitHub" links (the App's install page, which org members who are not owners can open too; unset, the latter falls back to the installation's settings page) and to find Riffle's own check run |
| `GITHUB_URL` | `https://github.com` | GitHub web address (GitHub Enterprise: your host) |
| `GITHUB_API_URL` | `https://api.github.com` | GitHub API address |
| `LOKI_URL` | unset | Loki for the PR page's activity panel, e.g. `http://loki.observability.svc:3100`; unset shows "activity unavailable" |
| `EXPLAINER_URL` | unset | The explainer, e.g. `http://explainer.riffle-serving.svc.cluster.local:8080`; unset still shows "Ask AI" (once the installation opts in), and a click says the AI summary is not set up |
| `EXPLAINER_TIMEOUT_SECONDS` | `120` | How long "Ask AI" waits for the explainer |
| `DB_HOST` | `127.0.0.1` | Postgres host (dashboard and worker) |
| `DB_PORT` | `5432` | Postgres port |
| `DB_USER` | required | Postgres login (a `riffle_app` role) |
| `DB_NAME` | required | Postgres database |
| `DB_PASSWORD` | empty | Password; leave empty for IAM login through the Cloud SQL Proxy |
| `DB_SSLMODE` | unset | `require` for TLS |
| `DB_POOL_MAX` | `5` | Connection pool size |
| `PUBSUB_PROJECT_ID` | required (worker) | GCP project of the Pub/Sub subscription |
| `SUBSCRIPTION_APP_INSTALLATION_EVENTS` | required (worker) | Subscription to `installation-events` |
| `SUBSCRIPTION_APP_OUTCOME_EVENTS` | unset | Subscription to `outcome-events`; unset: files are read only on install |
| `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` | unset (worker) | The App's id and private key (PEM); unset: `riffle.yml` files are not read |
| `PUBSUB_EMULATOR_HOST` | unset | `host:port` of a Pub/Sub emulator; unset uses the metadata server's credentials |
| `NODE_ENV` | set by Next.js | `production` makes `APP_BASE_URL` required |
| `PORT`, `HOSTNAME` | `3000`, `0.0.0.0` (image) | Where the dashboard listens |
| `APP_TEST_DATABASE_URL` | unset | Tests only: an admin URL of an empty Postgres for the Postgres tests |
