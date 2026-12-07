# 0046: Live queue over server-sent events from a Postgres notification

- **Date:** 2026-12-07
- **Status:** Accepted
- **Owners:** #8 GitHub App (dashboard)

## Context

The dashboard's queue was read once per page load, so a reviewer saw a new score or a closed PR only after
reloading. Scores are written by the scorer into `score_results`, and closes reach `outcome_prs` and
`mined_prs`; all three tables are in Postgres, which the dashboard already reads under row-level security
(ADR 0025). The dashboard runs as Next.js server processes behind the Gateway, with no message broker of its
own. Updates must not reorder rows under the reader's cursor, and nothing may leave the installation.

## Decision

- A trigger on `score_results`, `outcome_prs` and `mined_prs` sends
  `pg_notify('queue_changed', {"tenant", "repo", "pr", "kind"})` on writes that change an installation's
  open queue (`infra/db/migrations/20261214000001_queue_changed_notify.sql`). `kind` is `opened` (a PR's first
  score), `scored` (a later score) or `closed` (`closed_at` set). The payload is ids only, never PR content.
- A close only notifies for a PR scored in the last 60 days (the queue's open window), so loading old
  outcomes says nothing. Rows with a null `tenant_id` (the public corpus) never notify.
- Each dashboard server process holds one `LISTEN queue_changed` connection (`services/app/lib/live.ts`) and
  forwards each event only to the open streams of the installation it names, after the same access check
  as the pages.
- The browser subscribes with server-sent events at `/i/<installation>/events`; the server sends a heartbeat
  every 25 seconds.
- The page never reorders rows on its own: it shows an "N updates · Show" pill, and a click re-reads the
  queue through row-level security, keeping the view, page and search.
- Fail open: the client reconnects with backoff (1 s doubling to 30 s, with jitter); after 3 failed attempts
  it polls `/i/<installation>/events/count` every 60 seconds. It pauses while the tab is hidden and catches
  up once when it comes back.

## Options not taken

| Option | Why not |
| --- | --- |
| Poll the queue every few seconds | Re-runs the full queue query per open tab; slow to show changes at a sane interval |
| Subscribe the dashboard to the `score-results` Pub/Sub topic | A subscription per server process to fan out, and closes do not pass through that topic |
| WebSockets | The stream is one-way; server-sent events reconnect on their own and pass through the Gateway as plain HTTP |
| Payload with the score or band | Notifications bypass row-level security; ids only keep every read under it |
| Reorder rows as events arrive | Rows would move under the reader's cursor and keyboard focus |

## Consequences

- One extra Postgres connection per dashboard server process, held open.
- Score and close writes run the trigger; the close branch reads `score_results` for the PR.
- No invariant is affected: the LLM is not involved, nothing leaves the installation, and the queue order
  is unchanged until the reader asks for it.
- The keyboard shortcuts, inline reasons, first-run steps and stale-score tag shipped in the same change are
  dashboard-only and need no decision record.

## Revisit if

- Dashboard server processes grow to the point where one listening connection each strains the
  connection limit.
- Postgres is fronted by a pooler in transaction mode, which does not carry `LISTEN`.
- A second consumer needs the same events, which would argue for a topic instead.

## Open

- The connection count per process has not been measured under staging load.
