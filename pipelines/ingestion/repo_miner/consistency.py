"""Check that a dataset and the snapshot table built from it still match (same mined_at, version, head and outcome per PR)."""
from __future__ import annotations

KEY = ("repo", "pr_number")
CHECKED = ("miner_version", "mined_at", "head_sha", "outcome_3class")


def stale_prs(dataset, snapshots) -> dict:
    """{"missing": PRs in the snapshots but not the dataset, "changed": PRs whose
    copied columns differ}, as lists of (repo, pr_number). Both empty means the
    tables match. `dataset` and `snapshots` are pandas DataFrames."""
    cols = [c for c in CHECKED if c in dataset.columns and c in snapshots.columns]
    snap = snapshots.drop_duplicates(list(KEY)).set_index(list(KEY))[cols]
    data = dataset.drop_duplicates(list(KEY)).set_index(list(KEY))[cols]
    missing = snap.index.difference(data.index)
    both = snap.index.intersection(data.index)
    a, b = snap.loc[both], data.loc[both]
    differs = ~((a == b) | (a.isna() & b.isna())).all(axis=1)
    return {"missing": list(missing), "changed": list(both[differs.to_numpy()])}
