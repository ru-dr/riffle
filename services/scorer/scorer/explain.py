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

Besides the top reasons, the row carries the full attribution (ADR 0035): the rank and the three outcome probabilities
taken apart, feature by feature, from a base value to the stored score. SHAP is additive in the softmax margins, not in
the probabilities, so the margins are walked in a straight line from the base (LightGBM's expected margins, the bias
column of pred_contrib) to this PR's margins, and each feature is credited with the probability change along its own
part of the step (integrated gradients of the softmax, which add up to the whole change). Then:

    base + features (the top 20, then "other N") = the LightGBM member's output
    + blend (the XGBoost and logistic-regression members and the calibration, one honest remainder) = the stored score

so the parts add up exactly to the rank the queue shows, and to each stored probability. The score is never touched:
it is read from the stored record.

The LLM is never called here; the optional summary is the explainer's (services/explainer).
"""
from __future__ import annotations

import logging
import math
import re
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
TOP_FEATURES = 20         # attribution: the largest |rank contribution| features, then one "other" bucket
PATH_STEPS = 64           # midpoint steps of the straight path from the base margins to this PR's margins
EXPLAINS, METHOD = "rank_score", "lgb_tree_shap"
OUTCOMES = ("p_lands_clean", "p_lands_after_rework", "p_goes_nowhere")    # the outcome model's class order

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


def shap_with_bias(variant, X) -> tuple[np.ndarray, np.ndarray]:
    """(k features, 3 classes) SHAP values of the LightGBM outcome member for the one row in X, and its (3,) bias (the
    expected margin of each class), both averaged over seeds."""
    seeds = variant.bundle["seeds"]
    total, bias = 0, 0
    k = X.shape[1]
    for s in seeds:
        booster = seeds[s]["outcome"]["models"]["lgb"]
        c = np.asarray(booster.predict(X, pred_contrib=True), dtype=float).reshape(len(X), 3, k + 1)
        total = total + c[0, :, :k].T
        bias = bias + c[0, :, k]
    return total / len(seeds), bias / len(seeds)


def contributions(variant, X) -> np.ndarray:
    """(k features, 3 classes) SHAP values of the LightGBM outcome member for the one row in X, averaged over seeds."""
    return shap_with_bias(variant, X)[0]


# ------------------------------------------------------------------ the full attribution (ADR 0035)

# Feature groups for the dashboard's flow chart, after the feature families of the miner's ARCHITECTURE.md (section 5)
# and outcome_features.py's engineered history. First match wins. Every model input has a group (tests/test_explain.py
# checks); "other" is only for an input a later model adds before this table knows it.
GROUPS = {
    "size": "Size and spread of the change",
    "tests": "Tests",
    "history": "Repository and file history",
    "author": "The author",
    "checks": "CI, scanners and dependencies",
    "text": "Title, intent and review signals",
    "other": "Other inputs",
}
_GROUP_RULES: tuple[tuple[str, str], ...] = (
    ("tests", r"test"),
    ("author", r"^(ah_|author_|c_exp_|agent_recent_)|^(EXP|SEXP|head_from_fork|head_branch_agent_prefix)$"),
    ("checks", r"(^|_)ci(_|$)|^(semgrep_|osv_|ghsa_|vuln_|n_deps_)|^(n_major_bumps|dependency_major_bump_count"
               r"|hardcoded_secret_added|touches_lockfile|touches_dep_manifest|unused_import_or_dead_code_added"
               r"|new_env_or_config_key|observability_delta|bound_or_comparison_edit|migration_reversibility"
               r"|api_contract_change)$"),
    ("text", r"^c_llm_|^(title_len|has_milestone|targets_default_branch|declared_hotfix|refactor_vs_behavior"
             r"|change_intent|unrelated_change_share|semantic_risk_1to5)$"),
    ("history", r"^(rh\d*_|repo_|similar_pr_|path_failure_mode_|concurrent_open_prs_)|revert|fix|churn|hotspot"
                r"|mod_line|cochange|abandoned|_age_days|merge_burst|^(AGE|FIX|max_NUC|max_NDEV|base_behind_by"
                r"|path_detection_lag_days|revealed_path_scrutiny|release_cycle_position|has_contributing"
                r"|has_agents_md|max_file_top_author_share|max_file_minor_contributor_count)$"),
    ("size", r"^(LA|LD|LT|NF|ND|NS|Entropy|lang_mix|patch_missing_files|docs_only|c_churn|c_delete_share"
             r"|c_files_per_dir|ccn_delta|max_ccn_changed_func|n_funcs_modified|max_file_complexity_ccn"
             r"|sum_file_complexity_ccn)$|^(n_files_|touches_|frac_)|pctile"),
)
_GROUP_RE = tuple((g, re.compile(rx)) for g, rx in _GROUP_RULES)


def group_of(feature: str) -> str:
    for g, rx in _GROUP_RE:
        if rx.search(feature):
            return g
    return "other"


def _softmax(m: np.ndarray) -> np.ndarray:
    e = np.exp(m - m.max())
    return e / e.sum()


def probability_contributions(S: np.ndarray, bias: np.ndarray, steps: int = PATH_STEPS) -> np.ndarray:
    """(k, 3): the change of each class probability credited to each feature, on the straight path of the margins from
    `bias` to `bias + S.sum(0)`: the integral of the softmax's Jacobian times the feature's own margin step. The rows
    add up to softmax(end) - softmax(bias); the small quadrature remainder is spread over the features in proportion
    to their size, so the sum is exact. Each row sums to 0 over the classes: a feature moves probability between the
    outcomes, it does not create any."""
    D = S.sum(axis=0)
    J = np.zeros((3, 3))
    for t in (np.arange(steps) + 0.5) / steps:
        p = _softmax(bias + t * D)
        J += np.diag(p) - np.outer(p, p)
    C = S @ (J / steps).T
    residual = (_softmax(bias + D) - _softmax(bias)) - C.sum(axis=0)
    size = np.abs(C).sum(axis=1)                            # one share per feature: rows keep summing to 0
    total = size.sum()
    share = size / total if total > 0 else np.full(len(C), 1.0 / max(len(C), 1))
    return C + np.outer(share, residual)


def _rank(p) -> float:
    return float(p[0] + ranking.REWORK_WEIGHT * p[1])


def _r(v) -> float:
    return round(float(v), 6)


def _parts(c: np.ndarray) -> dict:
    """One contribution: to the rank and to each outcome probability."""
    return {"rank": _r(_rank(c)), **{k: _r(c[i]) for i, k in enumerate(OUTCOMES)}}


def _plain(v):
    """A JSON value: numpy scalars to Python, NaN to null (null is not 0)."""
    if v is None:
        return None
    if isinstance(v, (bool, np.bool_)):
        return bool(v)
    if isinstance(v, (int, np.integer)):
        return int(v)
    if isinstance(v, (float, np.floating)):
        return float(v) if math.isfinite(float(v)) else None
    return str(v)


def feature_part(feature: str, value, c: np.ndarray) -> dict:
    """One input's part, with its plain-language label and its value formatted as the reasons format it."""
    label, kind = TEMPLATES.get(feature, (feature, "num"))
    return {"feature": feature, "label": label[:200], "group": group_of(feature), "value": value,
            "display": fmt(value, kind)[:80], **_parts(c)}


def attribution(variant, X, features: dict, record: dict, top_n: int = TOP_FEATURES) -> dict | None:
    """The full attribution of one stored score (contracts/explanation.schema.json, attribution), or None when the
    record has no rank or probabilities. Values are rounded to 6 places and the blend remainder is taken on the
    rounded parts, so base + features + other + blend equals the stored rank and each stored probability exactly."""
    final = np.array([np.nan if record.get(k) is None else record[k] for k in OUTCOMES], dtype=float)
    rank = record.get("rank_score")
    if rank is None or not np.all(np.isfinite(final)):
        return None
    S, bias = shap_with_bias(variant, X)
    C = probability_contributions(S, bias)
    names = list(X.columns)
    w = C[:, 0] + ranking.REWORK_WEIGHT * C[:, 1]
    order = [int(i) for i in np.argsort(-np.abs(w), kind="stable") if np.isfinite(w[i])]
    top, rest = order[:top_n], order[top_n:]
    p0, member = _softmax(bias), _softmax(bias + S.sum(axis=0))

    base = {"rank": _r(_rank(p0)), **{k: _r(p0[i]) for i, k in enumerate(OUTCOMES)}}
    feats = [feature_part(names[i], _plain(features.get(names[i])), C[i]) for i in top]
    other = {"count": len(rest), **_parts(C[rest].sum(axis=0) if rest else np.zeros(3))}
    by_group: dict[str, list[int]] = {}
    for i in order:
        by_group.setdefault(group_of(names[i]), []).append(i)
    groups = [{"group": g, "label": GROUPS[g], "count": len(ix), **_parts(C[ix].sum(axis=0))}
              for g, ix in by_group.items()]
    groups.sort(key=lambda g: -abs(g["rank"]))
    stored = {"rank": float(rank), **{k: float(final[i]) for i, k in enumerate(OUTCOMES)}}
    # What the other members and the calibration did, from the LightGBM member's output to the stored score.
    blend = {k: _r(stored[k] - base[k] - sum(f[k] for f in feats) - other[k]) for k in stored}
    return {
        "base": base,
        "member": {"rank": _r(_rank(member)), **{k: _r(member[i]) for i, k in enumerate(OUTCOMES)}},
        "final": {k: _r(v) for k, v in stored.items()},
        "features": feats,
        "other": other,
        "blend": blend,
        "groups": groups,
        # Every input's part of the rank, compact (parallel arrays, largest |part| first), so the dashboard can draw
        # all of them. Values are not repeated here: only the top features carry theirs (ADR 0024, ADR 0035).
        "all": {"feature": [names[i] for i in order], "group": [group_of(names[i]) for i in order],
                "rank": [_r(w[i]) for i in order]},
        "n_features": len(names),
    }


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


def row(record: dict, reasons_: list[dict], now: str, attribution_: dict | None = None) -> dict:
    """contracts/explanation.schema.json"""
    return {"delivery_id": record["delivery_id"], "tenant_id": record["tenant_id"], "repo": record["repo"],
            "pr_number": record["pr_number"], "model_version": record["model_version"], "explains": EXPLAINS,
            "method": METHOD, "reasons": reasons_, "attribution": attribution_, "llm_summary": None, "llm_checklist": None, "llm_model": None,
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
        try:
            full = attribution(variant, X, features, record)
        except Exception:  # noqa: BLE001  the reasons are still worth storing without the full picture
            full = None
            log.warning("attribution failed: reasons only", exc_info=True,
                        extra={"delivery_id": record.get("delivery_id"), "tenant_id": record.get("tenant_id")})
        stored = self.store.insert_explanation(row(record, rs, self.now(), full))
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
