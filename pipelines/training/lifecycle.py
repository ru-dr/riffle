"""
lifecycle.py - the model lifecycle's settings and arithmetic (ADR 0037), shared by the daily health job
(outcome/health.py), the promoter (outcome/promote.py) and the trainer's retrain job (services/trainer).

Settings: a tenant's `org_rules` `model.lifecycle` and `org_config` `monitoring.drift`, over the contract defaults.
The defaults below are the schemas' (contracts/org_rules.schema.json, contracts/org_config.schema.json);
tests/test_lifecycle.py fails if they part.

Arithmetic, numpy only:
  - psi             population stability index of a feature or a predicted probability, window against reference
  - calibration_error   classwise, 15 equal-size groups: the evaluation script's `calibration_error`, so a live
                        number means what the gates' CALIBRATION_LIMIT means
  - skill           1 - Brier / Brier of the base rate on the same rows: the trainer's `val_skill`
  - health_status, retrain_reason, rollback_reason   the decisions, as pure functions

Null is not a pass: a number that could not be measured is None, and a decision on None is "not enough data",
never ok.
"""
from __future__ import annotations

import copy
import math
import re

import numpy as np

CLASSES = ("lands_clean", "lands_after_rework", "goes_nowhere")
ECE_BINS = 15
PSI_BINS = 10
PSI_EPS = 1e-4
SCHEDULE_DAYS = {"daily": 1, "weekly": 7, "monthly": 30}

# contracts/org_rules.schema.json  model.lifecycle
LIFECYCLE_DEFAULTS = {
    "retrain": {"enabled": True, "schedule": "weekly", "min_new_outcomes": 200, "on_drift": True},
    "promotion": {"max_skill_drop": 0.005, "calibration_limit": 0.03},
    "auto_rollback": {"enabled": True, "window_days": 14, "min_outcomes": 200, "max_skill_drop": 0.05},
    "calibration": {"method": "none"},
}
# contracts/org_config.schema.json  monitoring.drift
DRIFT_DEFAULTS = {"enabled": True, "metric": "psi", "threshold": 0.2, "window_days": 7, "reference_days": 90,
                  "min_prs": 50, "notify": "dashboard"}


def _merge(defaults: dict, given) -> dict:
    """defaults with the given keys laid over them, recursively; keys the defaults do not know are dropped, and a
    value of the wrong shape (a dict where a number belongs) keeps the default."""
    out = copy.deepcopy(defaults)
    if not isinstance(given, dict):
        return out
    for k, v in given.items():
        if k not in out:
            continue
        if isinstance(out[k], dict):
            out[k] = _merge(out[k], v)
        elif not isinstance(v, dict):
            out[k] = v
    return out


def settings(org_rules: dict | None = None, org_config: dict | None = None) -> tuple[dict, dict]:
    """(lifecycle, drift) for one tenant, from its org_rules and org_config documents (either may be partial)."""
    lifecycle = ((org_rules or {}).get("model") or {}).get("lifecycle")
    drift = ((org_config or {}).get("monitoring") or {}).get("drift")
    return _merge(LIFECYCLE_DEFAULTS, lifecycle), _merge(DRIFT_DEFAULTS, drift)


def model_name(repo: str, template: str = "riffle-outcome-{owner}-{repo}") -> str:
    """The scorer's naming rule (services/scorer/riffle_scorer/registry.py model_name), repeated here because the
    training image does not carry the scorer: facebook/react -> riffle-outcome-facebook-react."""
    owner, _, name = repo.partition("/")
    slug = lambda s: re.sub(r"[^A-Za-z0-9_.-]+", "-", s.strip()).strip("-").lower()  # noqa: E731
    return template.format(owner=slug(owner), repo=slug(name), slug=slug(repo.replace("/", "-")))


def split_version(model_version: str) -> tuple[str, str, str]:
    """score_results.model_version, `<model>/<version>/<bundle>` -> (model, version, bundle)."""
    parts = ((model_version or "").split("/", 2) + ["", ""])[:3]
    return parts[0], parts[1], parts[2]


# ---------------------------------------------------------------- arithmetic
def _finite(x) -> np.ndarray:
    a = np.asarray(x, dtype=float)
    return a[np.isfinite(a)]


def psi(reference, window, bins: int = PSI_BINS, min_n: int = 1) -> float | None:
    """Population stability index of `window` against `reference`. Numbers: the reference's quantiles cut both
    into up to `bins` groups. Anything else (categories, flags as text): one group per value. Missing values are a
    group of their own, so a feature that stops being filled shows as drift. None when either side has fewer than
    `min_n` values."""
    ref, win = list(reference), list(window)
    if len(ref) < max(min_n, 1) or len(win) < max(min_n, 1):
        return None
    numeric = all(isinstance(v, (int, float, np.integer, np.floating, bool, np.bool_)) or v is None
                  for v in ref + win)
    if numeric:
        r, w = np.asarray(ref, dtype=float), np.asarray(win, dtype=float)
        rf = r[np.isfinite(r)]
        if len(rf):
            edges = np.unique(np.quantile(rf, np.linspace(0, 1, bins + 1)[1:-1]))
            group = lambda a: np.where(np.isfinite(a), np.searchsorted(edges, a, side="right"), -1)  # noqa: E731
        else:
            group = lambda a: np.where(np.isfinite(a), 0, -1)  # noqa: E731
        gr, gw = group(r), group(w)
    else:
        key = lambda v: "\x00missing" if v is None or (isinstance(v, float) and math.isnan(v)) else str(v)  # noqa: E731
        gr, gw = np.array([key(v) for v in ref]), np.array([key(v) for v in win])
    groups = np.union1d(np.unique(gr), np.unique(gw))
    p = np.array([(gr == g).mean() for g in groups]) + PSI_EPS
    q = np.array([(gw == g).mean() for g in groups]) + PSI_EPS
    p, q = p / p.sum(), q / q.sum()
    return float(np.sum((q - p) * np.log(q / p)))


def _ece_binary(yb: np.ndarray, p: np.ndarray, bins: int) -> float:
    n = len(p)
    order = np.argsort(p, kind="stable")
    groups = [b for b in np.array_split(order, max(1, min(bins, n))) if len(b)]
    return float(sum(len(b) / n * abs(yb[b].mean() - p[b].mean()) for b in groups))


def calibration_error(P, y, bins: int = ECE_BINS) -> float | None:
    """Mean over the three outcomes of the equal-size-group calibration error (eval_script.ece_binary)."""
    P, y = np.asarray(P, dtype=float), np.asarray(y, dtype=int)
    if len(y) == 0:
        return None
    return float(np.mean([_ece_binary((y == k).astype(float), P[:, k], bins) for k in range(P.shape[1])]))


def skill(P, y) -> tuple[float | None, float | None]:
    """(skill, brier): 1 - Brier / Brier of the base rate of these rows, as the trainer's val_skill."""
    P, y = np.asarray(P, dtype=float), np.asarray(y, dtype=int)
    if len(y) == 0:
        return None, None
    P = np.clip(P, 1e-9, 1)
    P = P / P.sum(1, keepdims=True)
    hit = np.eye(P.shape[1])[y]
    brier = float(((P - hit) ** 2).sum(1).mean())
    base = float(((hit.mean(0, keepdims=True) - hit) ** 2).sum(1).mean())
    return (None if base <= 0 else float(1 - brier / base)), brier


# ---------------------------------------------------------------- decisions
def health_status(drift: dict, prediction_psi, max_feature_psi, live_calibration_error, n_outcomes: int,
                  min_outcomes: int, calibration_limit) -> tuple[str, list[str]]:
    """ok | warn | drift | insufficient_data, and why. drift: the predicted outcomes moved by at least the
    threshold. warn: half of it, an input at the threshold, or live calibration error above the limit."""
    reasons, measured = [], False
    t = float(drift["threshold"])
    status = "ok"
    if drift.get("enabled", True) and prediction_psi is not None:
        measured = True
        if prediction_psi >= t:
            status = "drift"
            reasons.append(f"predicted outcomes moved: PSI {prediction_psi:.3f} >= {t:g}")
        elif prediction_psi >= t / 2:
            status = "warn"
            reasons.append(f"predicted outcomes moving: PSI {prediction_psi:.3f} >= {t / 2:g}")
    if drift.get("enabled", True) and max_feature_psi is not None:
        measured = True
        if max_feature_psi >= t and status == "ok":
            status = "warn"
        if max_feature_psi >= t:
            reasons.append(f"an input moved: PSI {max_feature_psi:.3f} >= {t:g}")
    if live_calibration_error is not None and n_outcomes >= min_outcomes:
        measured = True
        if calibration_limit is not None and live_calibration_error > calibration_limit:
            status = "warn" if status == "ok" else status
            reasons.append(f"live calibration error {live_calibration_error:.3f} > {calibration_limit:g}")
    if not measured:
        return "insufficient_data", ["not enough PRs or outcomes to measure anything"]
    return status, reasons


def rollback_reason(live_skill, validation_skill, n_outcomes, policy: dict) -> str | None:
    """Why the serving version should go back to @previous, or None. None also when there is not enough data:
    fewer than min_outcomes outcomes, or either skill unknown, never counts as a failure."""
    if not policy.get("enabled", True):
        return None
    if live_skill is None or validation_skill is None or n_outcomes is None:
        return None
    if int(n_outcomes) < int(policy["min_outcomes"]):
        return None
    drop = float(validation_skill) - float(live_skill)
    if drop > float(policy["max_skill_drop"]):
        return (f"live skill {float(live_skill):.4f} on {int(n_outcomes)} outcomes is {drop:.4f} below the "
                f"validation skill {float(validation_skill):.4f} (limit {float(policy['max_skill_drop']):g})")
    return None


def retrain_reason(policy: dict, status: str | None, days_since_training: float | None,
                   new_outcomes: int | None) -> str | None:
    """'drift', 'schedule' or None for one repo's own model. Never more than once a day. A repo never trained is
    due on schedule once it has min_new_outcomes outcomes. Unknown new outcomes are not enough."""
    if not policy.get("enabled", True):
        return None
    if days_since_training is not None and days_since_training < 1:
        return None
    if status == "drift" and policy.get("on_drift", True):
        return "drift"
    interval = SCHEDULE_DAYS.get(policy.get("schedule"), 7)
    if days_since_training is not None and days_since_training < interval:
        return None
    if new_outcomes is None or int(new_outcomes) < int(policy.get("min_new_outcomes", 0)):
        return None
    return "schedule"
