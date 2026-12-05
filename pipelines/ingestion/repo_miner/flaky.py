"""Flaky-check detection for label_ci_fail: a merge-commit CI failure only from checks flaky at merge time does not count."""
from __future__ import annotations

import bisect
from datetime import datetime, timedelta

import config
from labels import CI_SIDECAR


def _ts(s) -> datetime | None:
    try:
        return datetime.fromisoformat(str(s).replace("Z", "+00:00")) if s else None
    except ValueError:
        return None


def apply(rows: list[dict], st: config.Settings) -> int:
    """Correct label_ci_fail / label_bad on rows whose CI failure is flaky-only.
    Returns how many rows changed."""
    if not st.flaky_detection:
        return 0
    passes: dict[str, list[datetime]] = {}
    for r in rows:
        sc = r.get(CI_SIDECAR) or {}
        at = _ts(sc.get("at"))
        for name in sc.get("rerun_passes") or []:
            if at:
                passes.setdefault(name, []).append(at)
    for v in passes.values():
        v.sort()
    lookback = timedelta(days=st.flaky_lookback_days)

    def flaky(name: str, t: datetime) -> bool:
        v = passes.get(name, [])
        return bisect.bisect_left(v, t) - bisect.bisect_left(v, t - lookback) >= st.flaky_min_rerun_passes

    changed = 0
    for r in rows:
        sc = r.get(CI_SIDECAR) or {}
        at, failing = _ts(sc.get("at")), sc.get("failing") or []
        if r.get("label_ci_fail") is not True or not at or not failing:
            continue
        if all(flaky(n, at) for n in failing):
            r["label_ci_fail"] = False
            r["ci_fail_flaky_only"] = True
            r["label_bad"] = bool(r.get("label_revert") or r.get("label_hotfix"))
            changed += 1
    return changed
