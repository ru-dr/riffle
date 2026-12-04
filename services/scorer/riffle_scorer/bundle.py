"""
bundle.py - loading a saved setup G bundle and turning features into probabilities.

The scoring half of pipelines/training/outcome/pipeline.ipynb (ADR 0023), lifted out so the service runs the same
arithmetic as training: the encoder, the three calibrated members, the geometric blend, the reason model with its
shrink towards the training base rate, and the post-merge label models. The notebook stays standalone and trains;
this module only loads what it saved. The queue scorer runs the same arithmetic from scorer/predict.py, a
statement-for-statement copy of the notebook; services/scorer/tests/test_one_model_code.py loads one bundle through
both and fails if any encoding or probability differs.

A bundle directory holds meta.json plus, per seed: outcome_lgb_s*.txt, outcome_xgb_s*.ubj, outcome_logreg_s*.json,
reason_lgb_s*.txt and label_<task>_lgb_s*.txt (absent when that label fell back to its base rate).
"""
from __future__ import annotations

import json
import os
from dataclasses import dataclass

import numpy as np
import pandas as pd
from scipy.special import expit, softmax

CLASSES = ("lands_clean", "lands_after_rework", "goes_nowhere")
REASONS = ("abandoned", "duplicate", "unwanted", "ci_technical", "unknown")
CLOSE_NAME = {"abandoned": "abandoned", "duplicate": "duplicate", "unwanted": "unwanted",
              "ci_technical": "ci_technical", "unknown": "other"}
MEMBERS = ("lgb", "xgb", "logreg")
BINARY_TASKS = ("bad", "bad_miner", "revert", "hotfix", "szz_bug")
# The training notebook's categorical columns. A bundle's meta.json does not list them, so the loader uses this
# list, as the notebook and the queue scorer (scorer/predict.py) do: a categorical column with no levels seen in
# training is unknown everywhere, never read as a number.
CATEGORICAL = ("migration_reversibility", "ghsa_max_severity_introduced", "api_contract_change",
               "refactor_vs_behavior", "change_intent", "tests_added_for_behavior_change")


def _flag(s: pd.Series) -> np.ndarray:
    """True / False / unknown (NaN) from bools, 0/1 or strings. The notebook's own rule (scorer/predict.py has the
    same code; tests/test_one_model_code.py keeps them equal)."""
    m = s.map(lambda v: 1.0 if v is True or v == 1 or str(v).lower() == "true" else
              0.0 if v is False or v == 0 or str(v).lower() == "false" else np.nan)
    return m.to_numpy(float)


class Encoder:
    """Raw columns -> the model matrix: numbers as floats, yes/no as 1/0, categories with the training levels."""

    def __init__(self, levels, features, categorical):
        self.levels, self.features, self.categorical = levels or {}, tuple(features), tuple(categorical)

    def transform(self, df: pd.DataFrame) -> pd.DataFrame:
        out = {}
        for c in self.features:
            s = df[c] if c in df else pd.Series(np.nan, index=df.index)
            if self.levels.get(c):
                out[c] = pd.Categorical(s.where(s.isna(), s.astype(str)), categories=self.levels[c])
            elif c in self.categorical:     # no value seen in training: unknown everywhere (XGBoost needs a level)
                out[c] = np.full(len(df), np.nan)
            elif s.dtype == object or pd.api.types.is_bool_dtype(s):
                out[c] = pd.Series(_flag(s), index=df.index) if s.dtype == object else s.astype(float)
            else:
                out[c] = pd.to_numeric(s, errors="coerce").astype(float)
        return pd.DataFrame(out, index=df.index)


class Dense:
    """For logistic regression: signed log1p, standardised, missing flags, one-hot categories. Saved as JSON."""

    @staticmethod
    def _log(Z):
        return np.sign(Z) * np.log1p(np.abs(Z))

    def transform(self, X: pd.DataFrame) -> np.ndarray:
        Z = ((self._log(X[self.num]) - self.mu) / self.sd).clip(-6, 6)
        parts = [Z.fillna(0).to_numpy(np.float32), X[self.miss].isna().to_numpy(np.float32)]
        for c, levels in self.cat.items():
            codes = pd.Categorical(X[c].astype(object), categories=levels).codes
            oh = np.zeros((len(X), len(levels)), np.float32)
            oh[np.flatnonzero(codes >= 0), codes[codes >= 0]] = 1
            parts.append(oh)
        return np.hstack(parts)

    @classmethod
    def from_dict(cls, o):
        e = cls()
        e.num, e.cat, e.miss = o["num"], o["cat"], o["miss"]
        e.mu, e.sd = pd.Series(o["mu"], index=e.num), pd.Series(o["sd"], index=e.num)
        return e


def apply_vector(Z, t):
    return softmax(Z / np.exp(t[0]) + np.r_[0.0, t[1:]], axis=1)


def apply_blend(Ps, th):
    k = len(Ps)
    wm = softmax(np.r_[0.0, th[:k - 1]])
    Z = np.log(np.clip(softmax(sum(a * np.log(np.clip(P, 1e-9, 1)) for a, P in zip(wm, Ps)), axis=1), 1e-9, 1))
    return softmax(Z / np.exp(th[k - 1]) + np.r_[0.0, th[k:]], axis=1)


def apply_post(P, post):
    """The optional extra calibration a tenant can ask for (org_rules model.lifecycle.calibration, ADR 0037),
    fitted by the trainer on held-out rows and saved in meta.json as post_calibration: a map per outcome on the
    blended probabilities, then renormalised. Absent or method none: P unchanged. scorer/predict.py has the same
    code; tests/test_one_model_code.py keeps them equal."""
    if not post or post.get("method", "none") == "none":
        return P
    P = np.clip(np.asarray(P, dtype=float), 1e-9, 1 - 1e-9)
    if post["method"] == "platt":
        Q = np.column_stack([expit(a * np.log(P[:, k] / (1 - P[:, k])) + b)
                             for k, (a, b) in enumerate(post["params"])])
    else:                                    # isotonic: the fitted steps, interpolated
        Q = np.column_stack([np.interp(P[:, k], x, y) for k, (x, y) in enumerate(post["params"])])
    Q = np.clip(Q, 1e-9, 1)
    return Q / Q.sum(1, keepdims=True)


def member_scores(name, m, X):
    """Raw class scores of one outcome member."""
    if name == "lgb":
        return m.predict(X, raw_score=True)
    if name == "xgb":
        import xgboost as xgb

        booster, n = m
        return np.log(np.clip(booster.predict(xgb.DMatrix(X, enable_categorical=True), iteration_range=(0, n)),
                              1e-9, 1))
    enc, coef, intercept = m
    return enc.transform(X) @ coef.T + intercept


@dataclass
class Bundle:
    """One loaded model folder: its encoder, its per-seed models and the meta.json it came from."""
    name: str
    path: str
    meta: dict
    encoder: Encoder
    seeds: dict

    @property
    def features(self):
        return tuple(self.meta["features"])

    @property
    def history_features(self):
        return tuple(c for c in self.features if c.startswith(("ah_", "rh90", "rh_open", "rh30", "rh180")))


def load(path: str, name: str | None = None) -> Bundle:
    """Load a bundle directory saved by the notebook. Needs lightgbm and xgboost."""
    import lightgbm as lgb
    import xgboost as xgb

    meta = json.load(open(os.path.join(path, "meta.json"), encoding="utf-8"))
    encoder = Encoder(meta.get("categorical_levels", {}), meta["features"], CATEGORICAL)
    seeds = {}
    for s, m in meta["seeds"].items():
        s = int(s)
        bx = xgb.Booster()
        bx.load_model(os.path.join(path, f"outcome_xgb_s{s}.ubj"))
        lj = json.load(open(os.path.join(path, f"outcome_logreg_s{s}.json"), encoding="utf-8"))
        models = {"lgb": lgb.Booster(model_file=os.path.join(path, f"outcome_lgb_s{s}.txt")),
                  "xgb": (bx, m["xgb_rounds"]),
                  "logreg": (Dense.from_dict(lj["dense"]), np.array(lj["coef"]), np.array(lj["intercept"]))}
        binary = {}
        for t in BINARY_TASKS:
            if t in m.get("label_platt", {}):
                p = m["label_platt"][t]
                binary[t] = (lgb.Booster(model_file=os.path.join(path, f"label_{t}_lgb_s{s}.txt")),
                             np.array(p[:2]), p[2], p[3])
            else:
                binary[t] = ("const", m["label_base_rate"][t])
        seeds[s] = {
            "outcome": {"models": models, "cal": {n: np.array(m["calibration"][n]) for n in MEMBERS},
                        "blend": np.array(m["blend"])},
            "reason": (lgb.Booster(model_file=os.path.join(path, f"reason_lgb_s{s}.txt")),
                       np.array(m["reason_calibration"]), m["reason_shrink"], np.array(m["reason_base_rate"])),
            "binary": binary}
    return Bundle(name=name or meta.get("name", os.path.basename(path)), path=path, meta=meta, encoder=encoder,
                  seeds=seeds)


def predict(bundle: Bundle, X: pd.DataFrame):
    """P (n, 3) outcome, R (n, 5) reasons, B {task: (n,)}; averaged over the bundle's seeds."""
    P, R, B = 0, 0, {t: 0 for t in BINARY_TASKS}
    for o in bundle.seeds.values():
        Ps = [apply_vector(member_scores(n, o["outcome"]["models"][n], X), o["outcome"]["cal"][n]) for n in MEMBERS]
        P = P + apply_blend(Ps, o["outcome"]["blend"])
        rm, rt, rlam, rbase = o["reason"]
        R = R + rlam * apply_vector(rm.predict(X, raw_score=True), rt) + (1 - rlam) * np.asarray(rbase)
        for task in BINARY_TASKS:
            b = o["binary"][task]
            B[task] = B[task] + (np.full(len(X), b[1]) if b[0] == "const" else
                                 b[2] * expit(b[1][0] * b[0].predict(X, raw_score=True) + b[1][1]) + (1 - b[2]) * b[3])
    k = len(bundle.seeds)
    return apply_post(P / k, bundle.meta.get("post_calibration")), R / k, {t: v / k for t, v in B.items()}


def prediction_columns(P, R, B) -> pd.DataFrame:
    """The probability columns of sample_output.csv, plus p_label_hotfix and p_label_bad_miner."""
    P = np.clip(P, 1e-6, 1)
    P = P / P.sum(1, keepdims=True)
    R = np.clip(R, 1e-6, 1)
    R = R / R.sum(1, keepdims=True)
    o = {"p_clean": P[:, 0], "p_rework": P[:, 1], "p_nowhere": P[:, 2]}
    for i, r in enumerate(REASONS):
        o[f"p_reason_{r}"] = R[:, i]
    for i, r in enumerate(REASONS):
        o[f"p_close_reason_{CLOSE_NAME[r]}"] = R[:, i]
    o["p_label_merged"] = P[:, 0] + P[:, 1]
    o["p_label_rework"] = P[:, 1] / (P[:, 0] + P[:, 1])
    for i, r in enumerate(REASONS[:4]):
        o[f"p_label_{r}"] = R[:, i]
    for task in ("bad", "revert", "szz_bug", "hotfix", "bad_miner"):
        o[f"p_label_{task}"] = np.broadcast_to(B[task], (len(P),)).astype(float)
    return pd.DataFrame(o)
