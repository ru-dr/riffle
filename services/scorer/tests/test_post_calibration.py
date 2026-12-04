"""The extra calibration a tenant can ask for (org_rules model.lifecycle.calibration, ADR 0037): saved in a bundle's
meta.json as post_calibration, it is applied the same way by the queue scorer (scorer/predict.py, after the
notebook's predict_bundle) and by the model library the trainer scores with (riffle_scorer/bundle.py), the
probabilities still sum to 1, and a bundle without it scores exactly as before."""
from __future__ import annotations

import json
import shutil

import numpy as np
import pandas as pd
import pytest

from riffle_scorer import bundle as B
from scorer import predict
from test_one_model_code import _rows

POSTS = {
    "isotonic": {"method": "isotonic", "params": [[[0.0, 0.3, 0.6, 1.0], [0.05, 0.2, 0.7, 0.9]]] * 3},
    "platt": {"method": "platt", "params": [[0.8, 0.1], [1.2, -0.2], [1.0, 0.0]]},
}


@pytest.fixture(params=sorted(POSTS))
def calibrated_dir(request, tiny_model_dir, tmp_path):
    path = tmp_path / "calibrated"
    shutil.copytree(tiny_model_dir, path)
    meta = json.loads((path / "meta.json").read_text())
    meta["post_calibration"] = POSTS[request.param]
    (path / "meta.json").write_text(json.dumps(meta))
    return str(path)


def test_both_loaders_apply_the_same_calibration(calibrated_dir, tiny_model_dir):
    raw = _rows()
    pb, bb = predict.load_bundle(calibrated_dir), B.load(calibrated_dir)
    X = pb["encoder"].transform(raw)
    P, _, _ = predict.predict_bundle(pb, X)
    a = predict.apply_post(P, pb["meta"]["post_calibration"])
    b, _, _ = B.predict(bb, bb.encoder.transform(raw))
    np.testing.assert_allclose(a, b, rtol=0, atol=1e-12)
    np.testing.assert_allclose(a.sum(1), 1.0, atol=1e-9)
    plain, _, _ = B.predict(B.load(tiny_model_dir), bb.encoder.transform(raw))
    assert not np.allclose(a, plain)                               # it did something


def test_the_scorer_serves_the_calibrated_probabilities(calibrated_dir, tiny_model_dir, message):
    variant = predict.Variant(calibrated_dir)
    got = predict.predict(variant, pd.DataFrame(), message["row"])
    plain = predict.predict(predict.Variant(tiny_model_dir), pd.DataFrame(), message["row"])
    P = np.array([[plain.p_lands_clean, plain.p_lands_after_rework, plain.p_goes_nowhere]])
    want = predict.apply_post(P, variant.bundle["meta"]["post_calibration"])[0]
    assert [got.p_lands_clean, got.p_lands_after_rework, got.p_goes_nowhere] == pytest.approx(list(want), abs=1e-9)
    assert got.reasons == plain.reasons                            # only the outcome probabilities are recalibrated


def test_no_calibration_leaves_the_probabilities_alone():
    P = np.array([[0.2, 0.3, 0.5], [0.6, 0.1, 0.3]])
    assert predict.apply_post(P, None) is P and B.apply_post(P, {"method": "none"}) is P
