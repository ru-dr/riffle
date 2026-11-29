"""The queue scorer and the trainer run the same model arithmetic.

There are two loaders of a saved bundle: scorer/predict.py (the queue scorer; a statement-for-statement copy of the
training notebook, checked by test_same_as_training.py) and riffle_scorer/bundle.py (the model library the trainer
builds on and scores its held-out rows with). This test loads one bundle through both and fails if any input
encoding or probability differs, so the trainer can never judge a model with different arithmetic from the one
that serves it. predict.py is the reference: when they differ, bundle.py is the one to fix.
"""
from __future__ import annotations

import numpy as np
import pandas as pd
import pytest

import outcome_features as OF
from riffle_scorer import bundle as B
from scorer import predict

# Values a flag column can hold in a real row: bools, 0/1 in several types, strings in any case, blanks.
FLAG_VALUES = [True, False, 1, 0, 1.0, 0.0, "true", "false", "True", "FALSE", "1", "0", "1.0", "0.0", " TRUE ",
               "yes", "", None, np.nan, 2, "2"]


def test_flags_are_read_the_same_way():
    s = pd.Series(FLAG_VALUES, dtype=object)
    np.testing.assert_array_equal(predict._flag(s), B._flag(s))


def _rows(n=60, seed=1):
    rng = np.random.default_rng(seed)
    raw = pd.DataFrame({c: rng.gamma(1.0, 3.0, n) for c in OF.FEATURES if c not in predict.CATEGORICAL})
    raw["change_intent"] = rng.choice(["bugfix", "feature", "refactor", "unseen"], n)
    for c in predict.CATEGORICAL:                     # categorical columns that had no levels in training
        if c != "change_intent":
            raw[c] = rng.choice(["low", "high", "1", None], n)
    flag_col = next(c for c in OF.FEATURES if c not in predict.CATEGORICAL)
    raw[flag_col] = pd.Series(rng.choice(np.array(FLAG_VALUES, dtype=object), n), dtype=object)
    raw.loc[rng.random(n) < 0.3, "EXP"] = np.nan
    return raw


def test_inputs_are_encoded_the_same_way(tiny_model_dir):
    raw = _rows()
    a = predict.load_bundle(tiny_model_dir)["encoder"].transform(raw)
    b = B.load(tiny_model_dir).encoder.transform(raw)
    assert list(a.columns) == list(b.columns)
    for c in a.columns:
        if isinstance(a[c].dtype, pd.CategoricalDtype):
            assert list(a[c].astype(object).fillna("<na>")) == list(b[c].astype(object).fillna("<na>")), c
        else:
            np.testing.assert_array_equal(a[c].to_numpy(float), b[c].to_numpy(float), err_msg=c)


def test_probabilities_are_the_same(tiny_model_dir):
    raw = _rows()
    pb, bb = predict.load_bundle(tiny_model_dir), B.load(tiny_model_dir)
    X = pb["encoder"].transform(raw)
    a = predict.prediction_columns(*predict.predict_bundle(pb, X))
    b = B.prediction_columns(*B.predict(bb, bb.encoder.transform(raw)))
    assert list(a.columns) == list(b.columns)
    for c in a.columns:
        np.testing.assert_allclose(a[c].to_numpy(float), b[c].to_numpy(float), rtol=0, atol=1e-12, err_msg=c)


@pytest.mark.parametrize("name", ["REASONS", "CLOSE_NAME", "MEMBERS", "BINARY_TASKS", "CATEGORICAL"])
def test_the_constants_match(name):
    assert getattr(predict, name) == getattr(B, name)
