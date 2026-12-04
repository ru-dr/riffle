"""lifecycle.py (ADR 0037): its defaults are the contracts', the arithmetic means what the gates mean, and every
decision treats a number it could not measure as not enough data, never as a pass."""
import json
import os
import sys
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "pipelines" / "training"))
import lifecycle as L  # noqa: E402


def schema_defaults(node):
    if "properties" in node:
        return {k: schema_defaults(v) for k, v in node["properties"].items()}
    return node.get("default")


def test_the_defaults_are_the_contracts():
    rules = json.loads((ROOT / "contracts" / "org_rules.schema.json").read_text())
    config = json.loads((ROOT / "contracts" / "org_config.schema.json").read_text())
    assert schema_defaults(rules["properties"]["model"]["properties"]["lifecycle"]) == L.LIFECYCLE_DEFAULTS
    assert schema_defaults(config["properties"]["monitoring"]["properties"]["drift"]) == L.DRIFT_DEFAULTS


def test_settings_lay_a_tenants_keys_over_the_defaults():
    lifecycle, drift = L.settings({"model": {"lifecycle": {"retrain": {"schedule": "daily"}, "bogus": 1,
                                                           "promotion": {"calibration_limit": None}}}},
                                  {"monitoring": {"drift": {"threshold": 0.3}}})
    assert lifecycle["retrain"] == {**L.LIFECYCLE_DEFAULTS["retrain"], "schedule": "daily"}
    assert lifecycle["promotion"]["calibration_limit"] is None and "bogus" not in lifecycle
    assert drift["threshold"] == 0.3 and drift["window_days"] == 7
    assert L.settings(None, None) == (L.LIFECYCLE_DEFAULTS, L.DRIFT_DEFAULTS)
    assert L.settings({"model": {"lifecycle": {"retrain": "nonsense"}}})[0] == L.LIFECYCLE_DEFAULTS


def test_model_name_is_the_scorers():
    sys.path.insert(0, str(ROOT / "services" / "scorer"))
    registry = pytest.importorskip("riffle_scorer.registry")
    for repo in ("facebook/react", "Acme Corp/Pay.ments", "a/b_c"):
        assert L.model_name(repo) == registry.model_name(repo, "riffle-outcome-{owner}-{repo}")


def test_split_version():
    assert L.split_version("riffle-outcome-setup-g/7/new_repos") == ("riffle-outcome-setup-g", "7", "new_repos")
    assert L.split_version("x") == ("x", "", "")


def test_psi_is_near_zero_for_the_same_distribution_and_large_for_a_shift():
    rng = np.random.default_rng(0)
    a, b = rng.normal(0, 1, 5000), rng.normal(0, 1, 5000)
    assert L.psi(a, b) < 0.02
    assert L.psi(a, rng.normal(1.0, 1, 5000)) > 0.2


def test_psi_sees_a_feature_that_stops_being_filled_and_categories():
    ref = [1.0, 2.0, 3.0, 4.0] * 50
    assert L.psi(ref, ref[:100] + [None] * 100) > 0.2
    cats = ["fix", "feature", "docs"] * 50
    assert L.psi(cats, cats) < 1e-6
    assert L.psi(cats, ["docs"] * 150) > 0.2


def test_psi_is_none_with_too_few_values():
    assert L.psi([1.0] * 10, [1.0] * 100, min_n=50) is None
    assert L.psi([], [1.0]) is None


def test_calibration_error_and_skill():
    rng = np.random.default_rng(1)
    P = rng.dirichlet([2, 2, 2], 20000)
    y = np.array([rng.choice(3, p=p) for p in P])
    assert L.calibration_error(P, y) < 0.02                      # honest probabilities
    assert L.calibration_error(np.clip(P * 1.6, 0, 1), y) > 0.05
    perfect, base = np.eye(3)[y], np.tile(np.bincount(y, minlength=3) / len(y), (len(y), 1))
    assert L.skill(perfect, y)[0] == pytest.approx(1.0)
    assert L.skill(base, y)[0] == pytest.approx(0.0, abs=1e-9)
    assert L.skill(np.zeros((0, 3)), np.zeros(0, int)) == (None, None)
    assert L.calibration_error(np.zeros((0, 3)), np.zeros(0, int)) is None


def test_health_status():
    d = L.DRIFT_DEFAULTS
    assert L.health_status(d, None, None, None, 0, 200, 0.03)[0] == "insufficient_data"
    assert L.health_status(d, 0.05, None, None, 0, 200, 0.03)[0] == "ok"
    assert L.health_status(d, 0.12, None, None, 0, 200, 0.03)[0] == "warn"
    assert L.health_status(d, 0.25, None, None, 0, 200, 0.03)[0] == "drift"
    assert L.health_status(d, 0.05, 0.4, None, 0, 200, 0.03)[0] == "warn"
    assert L.health_status(d, 0.05, None, 0.08, 300, 200, 0.03)[0] == "warn"
    assert L.health_status(d, 0.05, None, 0.08, 100, 200, 0.03)[0] == "ok"   # too few outcomes to judge it
    assert L.health_status({**d, "enabled": False}, 0.9, 0.9, None, 0, 200, 0.03)[0] == "insufficient_data"


def test_rollback_reason_needs_enough_outcomes_and_both_skills():
    p = L.LIFECYCLE_DEFAULTS["auto_rollback"]
    assert L.rollback_reason(0.10, 0.30, 500, p).startswith("live skill 0.1000")
    assert L.rollback_reason(0.10, 0.30, 199, p) is None
    assert L.rollback_reason(None, 0.30, 500, p) is None
    assert L.rollback_reason(0.10, None, 500, p) is None
    assert L.rollback_reason(0.27, 0.30, 500, p) is None
    assert L.rollback_reason(0.10, 0.30, 500, {**p, "enabled": False}) is None


def test_retrain_reason():
    p = L.LIFECYCLE_DEFAULTS["retrain"]
    assert L.retrain_reason(p, "ok", 8, 250) == "schedule"
    assert L.retrain_reason(p, "ok", 5, 250) is None                    # weekly: not yet
    assert L.retrain_reason(p, "ok", 8, 150) is None                    # not enough new outcomes
    assert L.retrain_reason(p, "ok", 8, None) is None                   # unknown is not enough
    assert L.retrain_reason(p, "drift", 2, 0) == "drift"
    assert L.retrain_reason(p, "drift", 0.5, 0) is None                 # at most once a day
    assert L.retrain_reason({**p, "on_drift": False}, "drift", 2, 0) is None
    assert L.retrain_reason(p, "ok", None, 250) == "schedule"           # never trained, enough outcomes
    assert L.retrain_reason({**p, "enabled": False}, "drift", 30, 9999) is None
    assert L.retrain_reason({**p, "schedule": "daily", "min_new_outcomes": 0}, "ok", 1.5, 0) == "schedule"
