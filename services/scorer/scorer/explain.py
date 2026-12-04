"""Why a PR ranks where it does: the top SHAP reasons for one score (contracts/explanation.schema.json, ADR 0034).

Off the scoring path. Scorer.handle calls `Explainer.run` only after the score is stored and published; anything that
goes wrong here is logged and counted, and the score is unchanged. The work is time-boxed (EXPLAIN_TIMEOUT_SECONDS):
past it the scorer moves on and the row, if it is still written, arrives late.

What is explained: the LightGBM outcome member of the blend, with LightGBM's exact TreeSHAP (`pred_contrib=True`),
averaged over the bundle's seeds, the method of pipelines/training/outcome/shap_report.py. It runs on exactly the
encoded row the score used (point in time: the same build_features output, no second read). The XGBoost and
logistic-regression members and the calibration are not included, so the reasons approximate the blend.

Each class's raw score is additive in the features, so the contribution of feature f to the rank (merge_first,
rank_score = p_clean + 0.6 x p_rework) is taken on the softmax margins against 'goes nowhere':
    weight_f = (c_clean - c_nowhere) + 0.6 x (c_rework - c_nowhere)
Positive raises the rank (more likely to land), negative lowers it.

The LLM is never called here; the optional summary is the explainer's (services/explainer).
"""
from __future__ import annotations

import logging
import math
import time
from concurrent.futures import ThreadPoolExecutor
from concurrent.futures import TimeoutError as FutureTimeout
from datetime import datetime, timezone

import numpy as np
from prometheus_client import Counter, Histogram

from . import ranking

log = logging.getLogger("scorer.explain")

EXPLAINED = Counter("riffle_scorer_explanations_total", "Explanations attempted after a score", ["result"])
EXPLAIN_SECONDS = Histogram("riffle_scorer_explain_seconds", "Time to compute and store one explanation",
                            buckets=(0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5))

TOP_K = 5
EXPLAINS, METHOD = "rank_score", "lgb_tree_shap"

# Plain-language labels for the inputs a maintainer meets most. The value is shown after the label, formatted by
# kind; an unknown value is shown as "unknown" (null is not 0). Anything else gets the generic line.
#   kind: count | pct (a 0-1 share) | days | hours | lines | bool | num | text
TEMPLATES: dict[str, tuple[str, str]] = {
    # the author's history in this repo (outcome_features.py, ah_*)
    "ah_n": ("Earlier PRs by this author in this repo", "count"),
    "ah_merged": ("Earlier PRs by this author that were merged here", "count"),
    "ah_nowhere": ("Earlier PRs by this author that went nowhere here", "count"),
    "ah_clean_rate": ("Share of the author's earlier PRs here that landed clean", "pct"),
    "ah_rework_rate": ("Share of the author's earlier PRs here that landed after rework", "pct"),
    "ah_nowhere_rate": ("Share of the author's earlier PRs here that went nowhere", "pct"),
    "ah_open_now": ("Other PRs by this author open here now", "count"),
    "ah_first_pr": ("First PR by this author in this repo", "bool"),
    "ah_days_since_prev_pr": ("Days since the author's previous PR here", "days"),
    "ah_tenure_days": ("Days since the author's first PR here", "days"),
    # the repo's recent handling (rh*)
    "rh90_n": ("PRs closed in this repo in the last 90 days", "count"),
    "rh90_clean_rate": ("Share of this repo's PRs in the last 90 days that landed clean", "pct"),
    "rh90_rework_rate": ("Share of this repo's PRs in the last 90 days that landed after rework", "pct"),
    "rh90_nowhere_rate": ("Share of this repo's PRs in the last 90 days that went nowhere", "pct"),
    "rh_open_now": ("PRs open in this repo now", "count"),
    "rh30_opened": ("PRs opened in this repo in the last 30 days", "count"),
    "rh180_out_n": ("Outside contributors' PRs closed here in the last 180 days", "count"),
    "rh180_out_clean_rate": ("Share of outside contributors' PRs here that landed clean (180 days)", "pct"),
    "rh180_out_nowhere_rate": ("Share of outside contributors' PRs here that went nowhere (180 days)", "pct"),
    "rh180_ft_n": ("First-time contributors' PRs closed here in the last 180 days", "count"),
    "rh180_ft_clean_rate": ("Share of first-time contributors' PRs here that landed clean (180 days)", "pct"),
    "rh180_ft_nowhere_rate": ("Share of first-time contributors' PRs here that went nowhere (180 days)", "pct"),
    "repo_outside_merge_rate": ("Share of outside contributors' PRs this repo merges", "pct"),
    "repo_median_first_response_hours": ("Median hours to a first response in this repo", "hours"),
    # size and spread of the change
    "LA": ("Lines added", "lines"),
    "LD": ("Lines deleted", "lines"),
    "LT": ("Lines in the touched files before the change", "lines"),
    "NF": ("Files changed", "count"),
    "ND": ("Directories changed", "count"),
    "NS": ("Top-level parts of the repo changed", "count"),
    "Entropy": ("How spread the change is across files (entropy)", "num"),
    "c_churn": ("Lines changed in total", "lines"),
    "c_delete_share": ("Share of the change that deletes lines", "pct"),
    "c_files_per_dir": ("Files changed per directory", "num"),
    "frac_test_lines": ("Share of changed lines in tests", "pct"),
    "frac_generated_lines": ("Share of changed lines in generated files", "pct"),
    "pr_size_pctile_repo": ("Size of the change among this repo's PRs (percentile)", "pct"),
    "nf_pctile_repo": ("Number of files among this repo's PRs (percentile)", "pct"),
    "test_only": ("Changes tests only", "bool"),
    "docs_only": ("Changes docs only", "bool"),
    "touches_migration": ("Touches a database migration", "bool"),
    "touches_lockfile": ("Touches a lockfile", "bool"),
    "touches_dep_manifest": ("Touches a dependency manifest", "bool"),
    "touches_ci_config": ("Touches CI configuration", "bool"),
    "touches_infra": ("Touches infrastructure files", "bool"),
    "touches_auth_path": ("Touches authentication or authorisation code", "bool"),
    "expected_test_cochange_missing": ("Tests that usually change with these files did not", "bool"),
    "base_behind_by": ("Commits the branch is behind its base", "count"),
    "concurrent_open_prs_same_files": ("Other open PRs touching the same files", "count"),
    "max_file_churn_90d": ("Most changes to one touched file in the last 90 days", "count"),
    "max_file_hotspot_score": ("Hotspot score of the most-changed touched file", "num"),
    "mean_file_age_days": ("Average age of the touched files", "days"),
    # the author
    "EXP": ("The author's earlier commits in this repo", "count"),
    "author_account_age_days": ("Age of the author's GitHub account", "days"),
    "author_file_familiarity": ("The author's familiarity with the touched files", "pct"),
    "author_days_since_last_change": ("Days since the author last changed this repo", "days"),
    "c_exp_zero": ("The author has no earlier commits here", "bool"),
    "head_from_fork": ("Opened from a fork", "bool"),
    # the PR itself
    "title_len": ("Length of the title (characters)", "count"),
    "has_milestone": ("Has a milestone", "bool"),
    "targets_default_branch": ("Targets the default branch", "bool"),
    "declared_hotfix": ("Declared as a hotfix", "bool"),
    "change_intent": ("Kind of change (as read from the diff)", "text"),
    "semantic_risk_1to5": ("Risk of the change as read from the diff (1-5)", "num"),
    "similar_pr_count": ("Similar earlier PRs found", "count"),
    "similar_pr_bad_rate": ("Share of similar earlier PRs that caused problems", "pct"),
}

DIRECTION_TEXT = {"raises": "raised its rank", "lowers": "lowered its rank"}


def fmt(value, kind: str) -> str:
    if value is None or (isinstance(value, float) and math.isnan(value)):
        return "unknown"
    if kind == "bool" or isinstance(value, bool):
        return "yes" if value in (True, 1, 1.0) else "no"
    if kind == "text" or isinstance(value, str):
        return str(value).replace("_", " ")
    v = float(value)
    if kind == "pct":
        return f"{round(v * 100)}%"
    if kind in ("count", "lines"):
        return f"{round(v):,}"
    if kind == "days":
        n = round(v)
        return f"{n} day" if n == 1 else f"{n} days"
    if kind == "hours":
        return f"{v:.1f} h" if v < 10 else f"{round(v)} h"
    return f"{v:.3g}"


def reason_text(feature: str, value, direction: str) -> str:
    label, kind = TEMPLATES.get(feature, (feature, "num"))
    if feature not in TEMPLATES:          # generic: "<feature> = <value> raised/lowered its rank"
        return f"{feature} = {fmt(value, kind)} {DIRECTION_TEXT[direction]}"
    return f"{label}: {fmt(value, kind)} ({DIRECTION_TEXT[direction]})"


def contributions(variant, X) -> np.ndarray:
    """(k features, 3 classes) SHAP values of the LightGBM outcome member for the one row in X, averaged over seeds."""
    seeds = variant.bundle["seeds"]
    total = 0
    for s in seeds:
        booster = seeds[s]["outcome"]["models"]["lgb"]
        k = X.shape[1]
        c = np.asarray(booster.predict(X, pred_contrib=True), dtype=float).reshape(len(X), 3, k + 1)
        total = total + c[0, :, :k].T
    return total / len(seeds)


def reasons(variant, X, features: dict, top_k: int = TOP_K) -> list[dict]:
    """The top_k inputs by |weight| on the rank, largest first, each with its value as the model saw it."""
    S = contributions(variant, X)
    w = (S[:, 0] - S[:, 2]) + ranking.REWORK_WEIGHT * (S[:, 1] - S[:, 2])
    names = list(X.columns)
    out = []
    for i in np.argsort(-np.abs(w), kind="stable")[:top_k]:
        if not np.isfinite(w[i]) or w[i] == 0:
            continue
        f = names[i]
        direction = "raises" if w[i] > 0 else "lowers"
        value = features.get(f)
        out.append({"feature": f, "value": value, "direction": direction, "weight": round(float(w[i]), 6),
                    "text": reason_text(f, value, direction)[:300]})
    return out


def row(record: dict, reasons_: list[dict], now: str) -> dict:
    """contracts/explanation.schema.json"""
    return {"delivery_id": record["delivery_id"], "tenant_id": record["tenant_id"], "repo": record["repo"],
            "pr_number": record["pr_number"], "model_version": record["model_version"], "explains": EXPLAINS,
            "method": METHOD, "reasons": reasons_, "llm_summary": None, "llm_checklist": None, "llm_model": None,
            "llm_at": None, "created_at": now}


def utcnow() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


class Explainer:
    """Computes and stores one explanation per ranked score, in a small pool so the scorer can stop waiting."""

    def __init__(self, store, timeout: float = 2.0, top_k: int = TOP_K, workers: int = 2, now=utcnow):
        self.store, self.timeout, self.top_k, self.now = store, timeout, top_k, now
        self.pool = ThreadPoolExecutor(max_workers=workers, thread_name_prefix="explain")

    def _work(self, record: dict, variant, X, features: dict) -> str:
        t0 = time.perf_counter()
        rs = reasons(variant, X, features, self.top_k)
        if not rs:
            return "empty"
        stored = self.store.insert_explanation(row(record, rs, self.now()))
        EXPLAIN_SECONDS.observe(time.perf_counter() - t0)
        return "stored" if stored else "duplicate"

    def run(self, record: dict, variant, X, features: dict) -> str:
        """Never raises. Returns stored, duplicate, empty, timeout or failed."""
        ctx = {"delivery_id": record.get("delivery_id"), "tenant_id": record.get("tenant_id")}
        try:
            result = self.pool.submit(self._work, record, variant, X, features).result(timeout=self.timeout)
        except FutureTimeout:
            result = "timeout"
            log.warning("explanation took longer than %ss: not waited for", self.timeout, extra=ctx)
        except Exception:  # noqa: BLE001  never on the scoring path
            result = "failed"
            log.warning("explanation failed: the score is unchanged", exc_info=True, extra=ctx)
        EXPLAINED.labels(result).inc()
        return result
