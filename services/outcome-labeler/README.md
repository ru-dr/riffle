# outcome-labeler (Python)

Writes what happened to a tenant's PRs into the label columns of `mined_prs`: merged or not and
why, reverted, hotfixed, broke CI on merge. The labels are made by the repo miner's own code
(`pipelines/ingestion/repo_miner/labels.py`, `merge_labels.py`, `github_api.py`), so a label
here means what it meant in training. ADR 0033.

```
intake ─► outcome-events ─► outcome-labeler ─► outcome_prs (what it knows about each closed PR)
                                  │          └► mined_prs  (label columns of the tenant's row)
                                  └─ reads GitHub as the App: the PR, its timeline, commits, files, CI
```

| Event (`contracts/outcome_event.schema.json`) | What it does |
| --- | --- |
| `pr_closed` | Reads the PR and its timeline; merge-outcome labels with `merge_labels.build_merge_labels` (rules only, never the LLM). Merged: keeps the PR's commits and files for matching later commits, and reads the merge commit's CI. Unmerged: the head commit's CI decides `label_ci_technical`, as in the miner |
| `pr_reopened` | Clears the PR's outcome (an open PR's labels are null) |
| `push` (default branch) | Reads each pushed commit and tests it against the repo's PRs merged in the last 90 days with `labels.revert_matcher` and `labels.hotfix_matcher`; keeps the first revert and hotfix |
| `check_suite` (default branch) | If the commit is a PR's merge commit, reads its CI with the miner's `check_conclusion` (push runs only) |

After each change the PR's columns are recomputed with `labels.outcome_labels`, observed through
now, and written. Windows close with time: a tenant's unsettled PRs are rewritten at most once per
`SETTLE_SECONDS`, when one of its events arrives, or with `python -m outcome_labeler settle <tenant>`.
A PR is settled once the 90-day lookahead has passed since its merge (or it closed unmerged) and its
`mined_prs` row has the labels.

What it writes to `mined_prs`: `closed_at`, `merged_at`, the merge-outcome columns
(`label_merged`, `label_rework`, `label_duplicate`, `label_unwanted`, `label_abandoned`,
`label_ci_technical`, `close_reason`, `close_reason_source`, `post_open_commits`,
`post_open_force_pushes`, `changes_requested_reviews`, `outcome_3class`, `nowhere_reason`), the
post-merge columns (`days_to_*`, `label_revert`, `label_hotfix`, `label_ci_fail`,
`label_ci_fail_optional`, `label_bad`, `ci_observed`, `*_window_closed`, `label_bad_observed`,
`label_szz_bug`, `ci_fail_flaky_only`) and `observed_through`. Never a feature, never `mined_at`.

Invariants:
- **The label rules are the miner's, imported, never re-implemented.** `tests/test_labeler.py`
  checks the columns against `labels.build_labels` for the same findings.
- **Null is not a pass.** No CI verdict seen: `label_ci_fail` null, `ci_observed` false. A timeline
  that cannot be read: its labels null. A revert not found: `days_to_revert` null, with
  `revert_window_closed` saying whether that is final.
- **One tenant at a time.** Every statement runs with `app.tenant_id` set to the event's tenant;
  row-level security keeps it off other tenants' rows and off the public corpus.
- **It only updates.** A PR whose `mined_prs` row does not exist yet (the pr-miner or the install
  backfill writes it) stays unsettled in `outcome_prs` and is written when the row appears.
- **The LLM is never called.** `close_reason_source` is always `rules`.

## Known limits

- **Nothing writes tenant rows of `mined_prs` yet** (the pr-miner and the install backfill are not
  built), so until then the labels wait in `outcome_prs`.
- **No SZZ:** `days_to_szz_fix`, `label_szz_bug` and `szz_window_closed` stay null, as in a miner
  run without `--szz`.
- **No flaky-check correction:** the miner's `flaky.apply` needs the repo's whole CI history; here
  `ci_fail_flaky_only` is false when CI was observed, and a failure from a flaky check counts.
- **A PR's own commits come from GitHub's PR commits list, which stops at 250 commits.**
- **A push lists at most 2048 commits**; a bigger push is matched only on those.
- **A tenant with no events** keeps its rows as last written (windows still open) until its next
  event or a manual `settle`: under row-level security the labeler cannot list tenants on its own.

## Configuration

| Variable | Source in the cluster | Default |
| --- | --- | --- |
| `GITHUB_APP_ID` | the Application's `env` (`6017381`) | required |
| `GITHUB_APP_PRIVATE_KEY` | `outcome-labeler-secrets` (External Secrets) | required |
| `PUBSUB_PROJECT_ID`, `SUBSCRIPTION_OUTCOME_LABELER_OUTCOME_EVENTS` | `riffle-platform-settings` | required |
| `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_NAME` | the chart (Cloud SQL Proxy sidecar, IAM login) | `127.0.0.1`, `5432` |
| `SETTLE_SECONDS` | — | `3600` |
| `MAX_HELD_MESSAGES` | — | `20` |
| `HEALTH_PORT`, `METRICS_PORT` | — | `8080`, `9090` |

Metrics: `riffle_outcome_labeler_events_total{kind,result}` (`ok`, `retry`, `invalid`). A message
is acknowledged once its labels are stored, or when it breaks the contract; when GitHub or Postgres
fail it is delivered again and, after five tries, kept on the dead-letter topic.

## Build, test, deploy

```bash
pip install -r requirements.txt -r requirements-dev.txt
python -m pytest tests -q        # fakes for GitHub and Postgres
# with a real Postgres and the migrations:
docker run -d --name pg -e POSTGRES_PASSWORD=pw -p 5432:5432 postgres:17
LABELER_TEST_DATABASE_URL=postgresql://postgres:pw@localhost:5432/postgres python -m pytest tests -q
```

| Step | Where |
| --- | --- |
| Image | `.github/workflows/images.yml` (`outcome-labeler`, built from the repo root) |
| Database | Migration `infra/db/migrations/20261203000002_outcome_prs.sql`; the login is granted `riffle_app` in `infra/k8s/platform/db-migrate/grants.sql` |
| Deploy | `infra/k8s/apps/staging/27-outcome-labeler.yaml`, 0 replicas until its image tag is set and KEDA enabled (the file says how) |
| Identity | `outcome-labeler` in `infra/terraform/envs/staging/09-identity.tf` (subscription, App key, database) |
