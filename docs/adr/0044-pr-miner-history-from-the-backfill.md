# 0044: The backfill hands the pr-miner its history through the snapshots bucket

- **Date:** 2026-12-04
- **Status:** Accepted
- **Owners:** #9 Inference and #5 Data ingestion

## Context

A live row's repo-wide columns (`features.merge_signals.COLUMNS` and `features.repo_local.COLUMNS`: merge rates, similar past PRs, release position) are computed by the batch code from earlier rows' sidecars, which the pr-miner reads from `history.partial.jsonl` in its state directory (ADR 0027). Nothing wrote that file, so those columns were null for every live row, while training rows had them. The history backfill (ADR 0040) mines each enabled repo's recent closed PRs with `mine_repo()`, but `finish_row()` strips the sidecars, and it runs as a CronJob with its own `emptyDir`, apart from the pr-miner's pods. Both identities (`tenant-workflow` and `pr-miner`) may already read and write the `snapshots` bucket (`infra/terraform/envs/staging/09-identity.tf`).

## Decision

- **The backfill calls `mine_repo()` with an `out_path`** in its state directory, so the miner writes its own crash-safe checkpoint (`<out>.partial.jsonl`), whose lines are the rows before their sidecars are stripped. The miner is not changed; batch output is identical.
- **The history is the backfill's finished rows** (those that pass `mined_dataset`, with the repo-wide columns and flaky-CI corrections as the batch run left them) **with their sidecars put back** from the checkpoint (`_repo_local`, `__merge_signals__`), one line per PR. The checkpoint is deleted afterwards.
- **It is uploaded to `gs://$BUCKET_SNAPSHOTS/pr-miner-history/<tenant>/<owner>__<name>/history.partial.jsonl`**, one object per tenant and repo, overwritten by each backfill of the repo. `BUCKET_SNAPSHOTS` comes from `riffle-platform-settings`, which both workloads already read; no new setting.
- **The pr-miner downloads it before mining a PR** when its state directory lacks the file or the object is newer (the local file takes the object's time), asking the bucket at most every 10 minutes per repo (`HISTORY_CHECK_S`). Code: `services/pr-miner/pr_miner/history.py`, called from `backfill.py` and `mining.py`.
- **Fail open on both sides.** An upload error is logged and the backfill request still finishes as `done` (its rows are in `mined_prs`). No bucket, no object or a download error leaves the file as it was; without one the columns stay null, as before. Mining is never blocked on the bucket.
- **Point-in-time** is the batch code's: a history PR counts only if it closed (merge signals) or merged and matured (repo-local) before the live PR opened. `services/pr-miner/tests/test_history.py` proves a PR closed after the live PR's open is not counted.

## Options not taken

| Option | Why not |
| --- | --- |
| A hook in `mine_repo()` that returns copies of the rows with sidecars | A miner change for what its checkpoint already writes |
| Rebuilding the sidecars in the pr-miner from `mined_prs` | The sidecars (touched files, title tokens, review times) are not columns of `mined_prs`; it would fork the miner's logic |
| A shared volume between the CronJob and the Deployment | The pods run apart and may land on other nodes; the bucket is already granted to both |

## Consequences

- `services/pr-miner/requirements.txt` adds `google-cloud-storage`.
- Live rows of a backfilled repo get repo-wide columns as training rows have them, closing that part of the training/serving gap in ADR 0027 and ADR 0040. `author_confirmed_maintainer` still needs `maintainers.json`, which the backfill does not write.
- The history object holds per-PR metadata (touched file paths, title and body tokens, review times). It stays in the installation's project bucket; it is not encrypted with the tenant's data key.
- Invariants: no LLM, nothing leaves the installation, scoring stays point-in-time.

## Revisit if

- The history grows stale enough to bias the repo-wide columns (see Open).
- Repo copies and state move to the bucket or a volume for other reasons (the pr-miner README TODO); the history should then move with them.

## Open

- The history is as old as the repo's last backfill: PRs closed since then are missing, so counts over the lookback shrink as time passes. Refreshing it (a periodic backfill, or appending rows as PRs close) is not decided.
- Whether the object should be encrypted with the tenant's data key, like the score log (ADR 0028).
- Deleting a tenant's `pr-miner-history/<tenant>/` prefix on uninstall.
