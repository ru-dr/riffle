# 0048: Shadow and off modes from org_config `mode`

- **Date:** 2026-12-07
- **Status:** Accepted
- **Owners:** #8 GitHub App (dashboard), #9 Inference (scorer)

## Context

`org_config` has declared a `mode` key (`active`, `shadow`, `off`) since its early versions, but no service read it: every installation was ranked and every ranked PR got a check run on GitHub. Teams want to try Riffle on a repository without anything appearing on their pull requests, and to stop it for a repository without uninstalling the App. The scorer already merges the dashboard's settings with the organisation's and each repository's `.github/riffle.yml` (ADR 0036). app-github is the only service that writes to GitHub (ADR 0020).

## Decision

- The scorer reads the merged `mode` per repository, cached a minute like the other settings, and puts it on every `ScoreResult` as the optional key `mode`.
- `shadow` scores, stores and logs exactly as `active`. app-github posts nothing for it: no token, no check run, no PR comment. The dashboard still shows every rank, with a notice that nothing is posted.
- `off` stores and publishes the PR unranked with the new reason `mode_off`; it is still listed. Nothing is posted.
- Settings that cannot be read, or are invalid, give `active`. A result without `mode` (an older scorer) is posted as before.
- A check run or comment posted earlier, in active mode, is left as it is.
- Contracts: `score_result` 1.3 (optional `mode`, `mode_off`), `score_log` 1.3 (`mode_off`), `org_config` 5.4. The dashboard's Settings page edits `mode`.

## Options not taken

| Option | Why not |
| --- | --- |
| Skip scoring in shadow mode | Shadow exists to measure Riffle before it touches a queue; that needs the scores and the score log |
| Decide in app-github from `tenant_settings` | app-github would need the merge of the `.github/riffle.yml` files the scorer already does; one reader keeps one answer |
| Delete earlier check runs when a repository leaves active mode | A neutral check never blocks a merge; deleting it needs more permission and gains little |

## Consequences

- `mode` stays a setting: it never changes what the model sees, so it is not hashed into `model_version`.
- The system still fails open: in `off` mode a PR is listed unranked, never hidden.
- The free plan's first-ranked order ignores `mode_off` like `plan_limit`.
- Metrics: `riffle_app_github_messages_total` gains the results `shadow` and `off`.

## Revisit if

- Teams ask for shadow mode to post something private (for example a comment only the author sees).
- A holdout (ADR 0019's `holdout_fraction`) is applied, and shadow mode should feed it.
