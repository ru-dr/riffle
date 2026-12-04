"""
train.py - fitting a setup G bundle (ADR 0023).

The training half of pipelines/training/outcome/pipeline.ipynb, lifted out as bundle.py lifted out the scoring
half: the same settings, the same calibration, the same blend, the same rules for a label with too few positives.
The arithmetic that both sides share (the encoder, the dense matrix for the logistic regression, vector scaling,
the geometric blend, a member's raw scores) is imported from the scorer, so a change there cannot quietly leave
training behind, and what this writes is loaded straight back by riffle_scorer.bundle.load.

What a bundle holds, per seed: LightGBM, XGBoost and logistic regression on the three outcomes, each calibrated
on validation rows and blended; a LightGBM over the five reasons a PR goes nowhere, shrunk towards the training
base rate for a model that will meet new repos; and one model per post-merge label, which falls back to that
label's base rate when too few positives were observed to fit anything honest.
"""
from __future__ import annotations

import json
import os
import time

import numpy as np
import pandas as pd
from scipy.optimize import minimize
from scipy.special import expit, log_softmax, softmax
from sklearn.linear_model import LogisticRegression

import outcome_features as OF
from riffle_scorer.bundle import (BINARY_TASKS, MEMBERS, REASONS, Dense, Encoder, apply_vector, member_scores)

THREADS = int(os.environ.get("RIFFLE_THREADS", 0)) or os.cpu_count() or 4
LGB_OUTCOME = dict(objective="multiclass", num_class=3, learning_rate=0.05, num_leaves=31, min_data_in_leaf=50,
                   feature_fraction=0.7, bagging_fraction=0.8, bagging_freq=1, lambda_l2=5.0,
                   num_threads=THREADS, verbose=-1)
XGB_OUTCOME = dict(objective="multi:softprob", num_class=3, tree_method="hist", device="cpu", eta=0.05, max_depth=6,
                   min_child_weight=20, subsample=0.8, colsample_bytree=0.7, reg_lambda=5.0, max_cat_to_onehot=8,
                   eval_metric="mlogloss", nthread=THREADS)
LGB_REASON = dict(objective="multiclass", num_class=len(REASONS), learning_rate=0.05, num_leaves=15,
                  min_data_in_leaf=100, feature_fraction=0.7, bagging_fraction=0.8, bagging_freq=1, lambda_l2=10.0,
                  num_threads=THREADS, verbose=-1)
LGB_BINARY = dict(objective="binary", learning_rate=0.02, num_leaves=7, min_data_in_leaf=300, feature_fraction=0.5,
                  bagging_fraction=0.8, bagging_freq=1, lambda_l2=50.0, num_threads=THREADS, verbose=-1)
ROUNDS, PATIENCE = 6000, 150
REASON_SHRINK_NEW_REPOS = 0.5
DAY = 86400


# ---------------------------------------------------------------- targets the notebook builds in prepare()
def targets(d: pd.DataFrame) -> pd.DataFrame:
    """The reason and post-merge columns to fit on. NaN means not observed and is never coerced to 0."""
    known = (d["y"] >= 0).to_numpy()
    merged = (d["y"] < 2).to_numpy() & known
    nowhere = (d["y"] == 2).to_numpy()
    code = d["nowhere_reason"].map({r: i for i, r in enumerate(REASONS)}) if "nowhere_reason" in d else np.nan
    out = pd.DataFrame(index=d.index)
    out["t_reason"] = np.where(nowhere, code, np.nan)
    col = lambda c: OF.flag(d[c]) if c in d else np.full(len(d), np.nan)  # noqa: E731
    for task, lab, win in (("revert", "label_revert", "revert_window_closed"),
                           ("hotfix", "label_hotfix", "hotfix_window_closed"),
                           ("szz_bug", "label_szz_bug", "szz_window_closed")):
        f, o = col(lab), col(win)
        out[f"t_{task}"] = np.where(merged & ((o == 1) | (f == 1)), f == 1, np.nan)
    fr, fh = col("label_revert") == 1, col("label_hotfix") == 1
    seen = ((col("revert_window_closed") == 1) | fr) & ((col("hotfix_window_closed") == 1) | fh)
    age_ok = (d["t_obs"] - d["t_close"]).to_numpy() >= 30 * DAY        # ADR 0021: revert or hotfix, 30 days on
    out["t_bad"] = np.where(merged & age_ok & (seen | fr | fh), fr | fh, np.nan)
    lb, lbo = col("label_bad"), col("label_bad_observed")
    out["t_bad_miner"] = np.where(merged & (lbo == 1), lb == 1, np.nan)
    return out


# ---------------------------------------------------------------- fitting the pieces
def fit_vector(Z, y, w):
    """Vector scaling: one temperature and a bias per class, by maximum likelihood on validation rows."""
    K = Z.shape[1]
    Yk = np.eye(K)[y]

    def nll(t):
        return -(w * (Yk * log_softmax(Z / np.exp(t[0]) + np.r_[0.0, t[1:]], axis=1)).sum(1)).sum() / w.sum()
    return minimize(nll, np.zeros(K), method="L-BFGS-B").x


def fit_platt(z, y, w):
    def nll(t):
        q = np.clip(expit(t[0] * z + t[1]), 1e-9, 1 - 1e-9)
        return -(w * (y * np.log(q) + (1 - y) * np.log(1 - q))).sum() / w.sum()
    return minimize(nll, np.array([1.0, 0.0]), method="L-BFGS-B").x


def fit_blend(Ps, y, w):
    """Geometric blend: softmax(sum_m w_m log P_m) with weights on the simplex, then temperature and biases."""
    k = len(Ps)
    L = [np.log(np.clip(P, 1e-9, 1)) for P in Ps]

    def nll(th):
        wm = softmax(np.r_[0.0, th[:k - 1]])
        Z = np.log(np.clip(softmax(sum(a * l for a, l in zip(wm, L)), axis=1), 1e-9, 1))
        Q = log_softmax(Z / np.exp(th[k - 1]) + np.r_[0.0, th[k:]], axis=1)
        return -(w * Q[np.arange(len(y)), y]).sum() / w.sum()
    return minimize(nll, np.zeros(k + 2), method="L-BFGS-B").x


def fit_encoder(d: pd.DataFrame, rows: np.ndarray) -> Encoder:
    """The categorical levels, taken from the training rows only."""
    levels = {c: sorted(d.loc[rows, c].dropna().astype(str).unique().tolist()) for c in OF.CATEGORICAL}
    return Encoder(levels, OF.FEATURES, OF.CATEGORICAL)


def fit_dense(X: pd.DataFrame) -> dict:
    """The logistic regression's matrix: signed log1p, standardised, missing flags, one-hot categories."""
    num = [c for c in X.columns if not isinstance(X[c].dtype, pd.CategoricalDtype)]
    cat = {c: list(X[c].cat.categories) for c in X.columns if c not in num}
    Z = np.sign(X[num]) * np.log1p(np.abs(X[num]))
    mu, sd = Z.mean().fillna(0), Z.std().replace(0, 1).fillna(1)
    return {"num": num, "cat": cat, "mu": mu.tolist(), "sd": sd.tolist(),
            "miss": [c for c in num if X[c].isna().any()]}


def _lgb(params, X, y, w, Xv, yv, wv, seed):
    import lightgbm as lgb

    dtr = lgb.Dataset(X, y, weight=w)
    return lgb.train(dict(params, seed=seed), dtr, ROUNDS,
                     valid_sets=[lgb.Dataset(Xv, yv, weight=wv, reference=dtr)],
                     callbacks=[lgb.early_stopping(PATIENCE, verbose=False)])


def fit_bundle(d, X, y, tr, va, weight, repo, seeds, reason_lam=1.0, on_step=None):
    """Every model of one split, per seed. tr and va are boolean masks over the rows of X."""
    import xgboost as xgb

    t = targets(d)
    wtr = OF.repo_weights(repo[tr]) * weight[tr]
    wva = OF.repo_weights(repo[va]) * weight[va]
    ytr, yva = y[tr], y[va]
    first = d["ah_n"].fillna(0).to_numpy() == 0
    heuristic = {kind: ((np.bincount(y[tr & m], minlength=3) + 1) / ((tr & m).sum() + 3)).tolist()
                 for kind, m in (("first_time", first), ("returning", ~first))}
    bundle = {"encoder": None, "heuristic": heuristic, "seeds": {}}
    for seed in seeds:
        t0 = time.time()
        out = {}
        lg = _lgb(LGB_OUTCOME, X[tr], ytr, wtr, X[va], yva, wva, seed)
        xg = xgb.train(dict(XGB_OUTCOME, seed=seed), xgb.DMatrix(X[tr], ytr, weight=wtr, enable_categorical=True),
                       ROUNDS, evals=[(xgb.DMatrix(X[va], yva, weight=wva, enable_categorical=True), "va")],
                       early_stopping_rounds=PATIENCE, verbose_eval=False)
        dense = fit_dense(X[tr])
        enc = Dense.from_dict(dense)
        lr = LogisticRegression(C=0.1, max_iter=2000).fit(enc.transform(X[tr]), ytr, sample_weight=wtr)
        models = {"lgb": lg, "xgb": (xg, xg.best_iteration + 1),
                  "logreg": (enc, lr.coef_, lr.intercept_), "dense": dense}
        cal, Pv = {}, []
        for name in MEMBERS:
            Zv = member_scores(name, models[name], X[va])
            cal[name] = fit_vector(Zv, yva, wva)
            Pv.append(apply_vector(Zv, cal[name]))
        out["outcome"] = {"models": models, "cal": cal, "blend": fit_blend(Pv, yva, wva)}

        yr = t["t_reason"].to_numpy()
        rt, rv = tr & np.isfinite(yr), va & np.isfinite(yr)
        rm = _lgb(LGB_REASON, X[rt], yr[rt].astype(int), OF.repo_weights(repo[rt]) * weight[rt], X[rv],
                  yr[rv].astype(int), weight[rv], seed)
        rcal = fit_vector(rm.predict(X[rv], raw_score=True), yr[rv].astype(int), weight[rv])
        rbase = np.bincount(yr[rt].astype(int), weights=weight[rt], minlength=len(REASONS))
        out["reason"] = (rm, rcal, reason_lam, rbase / rbase.sum())

        out["binary"] = {}
        for task in BINARY_TASKS:
            v = t[f"t_{task}"].to_numpy(float)
            bt, bv = tr & np.isfinite(v), va & np.isfinite(v)
            if bt.sum() < 500 or v[bt].sum() < 20 or bv.sum() < 100 or v[bv].sum() < 5:
                rate = float(np.average(v[bt], weights=weight[bt])) if bt.any() else float(np.nanmean(v))
                out["binary"][task] = ("const", 0.0 if not np.isfinite(rate) else rate)
                continue
            bm = _lgb(LGB_BINARY, X[bt], v[bt], OF.repo_weights(repo[bt]) * weight[bt], X[bv], v[bv],
                      weight[bv], seed)
            pl = fit_platt(bm.predict(X[bv], raw_score=True), v[bv], weight[bv])
            out["binary"][task] = (bm, pl, 1.0, float(np.average(v[bt], weights=weight[bt])))
        bundle["seeds"][seed] = out
        if on_step:
            const = [k for k, b in out["binary"].items() if b[0] == "const"]
            on_step(f"seed {seed}: lgb {lg.best_iteration} rounds, xgb {xg.best_iteration + 1}; "
                    f"blend {np.round(softmax(np.r_[0.0, out['outcome']['blend'][:2]]), 2).tolist()}; "
                    f"labels at base rate: {const or 'none'} ({time.time() - t0:.0f}s)")
    return bundle


def save_bundle(bundle, encoder: Encoder, path: str, info: dict) -> str:
    """Write the files riffle_scorer.bundle.load reads back."""
    os.makedirs(path, exist_ok=True)
    for f in os.listdir(path):
        os.remove(os.path.join(path, f))
    meta = {"features": list(encoder.features), "categorical_levels": encoder.levels,
            "heuristic": bundle["heuristic"], "reasons": list(REASONS), "binary_tasks": list(BINARY_TASKS),
            "members": list(MEMBERS), "seeds": {}, **info}
    for s, o in bundle["seeds"].items():
        m = o["outcome"]["models"]
        m["lgb"].save_model(os.path.join(path, f"outcome_lgb_s{s}.txt"))
        m["xgb"][0].save_model(os.path.join(path, f"outcome_xgb_s{s}.ubj"))
        _, coef, intercept = m["logreg"]
        json.dump({"dense": m["dense"], "coef": np.asarray(coef).tolist(),
                   "intercept": np.asarray(intercept).tolist()},
                  open(os.path.join(path, f"outcome_logreg_s{s}.json"), "w", encoding="utf-8"))
        o["reason"][0].save_model(os.path.join(path, f"reason_lgb_s{s}.txt"))
        platt, const = {}, {}
        for task, b in o["binary"].items():
            if b[0] == "const":
                const[task] = float(b[1])
            else:
                b[0].save_model(os.path.join(path, f"label_{task}_lgb_s{s}.txt"))
                platt[task] = list(map(float, b[1])) + [float(b[2]), float(b[3])]
        meta["seeds"][str(s)] = {
            "xgb_rounds": int(m["xgb"][1]),
            "calibration": {n: list(map(float, o["outcome"]["cal"][n])) for n in MEMBERS},
            "blend": list(map(float, o["outcome"]["blend"])),
            "reason_calibration": list(map(float, o["reason"][1])),
            "reason_shrink": float(o["reason"][2]),
            "reason_base_rate": list(map(float, o["reason"][3])),
            "label_platt": platt, "label_base_rate": const}
    json.dump(meta, open(os.path.join(path, "meta.json"), "w", encoding="utf-8"), indent=1)
    return path


CALIBRATION_METHODS = ("none", "isotonic", "platt")
ECE_BINS = 15


def fit_post_calibration(P: np.ndarray, y: np.ndarray, method: str) -> dict | None:
    """The extra calibration of org_rules model.lifecycle.calibration (ADR 0037), one map per outcome fitted on
    held-out probabilities; what riffle_scorer.bundle.apply_post reads back. None for method none."""
    if method not in CALIBRATION_METHODS:
        raise ValueError(f"calibration method must be one of {CALIBRATION_METHODS}")
    if method == "none":
        return None
    P = np.clip(np.asarray(P, dtype=float), 1e-9, 1 - 1e-9)
    params = []
    for k in range(P.shape[1]):
        yk = (y == k).astype(float)
        if method == "platt":
            z = np.log(P[:, k] / (1 - P[:, k]))
            params.append([float(v) for v in fit_platt(z, yk, np.ones(len(yk)))])
        else:
            from sklearn.isotonic import IsotonicRegression

            iso = IsotonicRegression(y_min=0.0, y_max=1.0, out_of_bounds="clip").fit(P[:, k], yk)
            params.append([list(map(float, iso.X_thresholds_)), list(map(float, iso.y_thresholds_))])
    return {"method": method, "params": params}


def calibration_error(P: np.ndarray, y: np.ndarray, bins: int = ECE_BINS) -> float:
    """Classwise calibration error over equal-size groups, as the evaluation script and lifecycle.py measure it."""
    out = []
    for k in range(P.shape[1]):
        yb, p = (y == k).astype(float), P[:, k]
        order = np.argsort(p, kind="stable")
        groups = [g for g in np.array_split(order, max(1, min(bins, len(p)))) if len(g)]
        out.append(sum(len(g) / len(p) * abs(yb[g].mean() - p[g].mean()) for g in groups))
    return float(np.mean(out))


def _scores(P: np.ndarray, y: np.ndarray) -> dict:
    P = np.clip(P / P.sum(1, keepdims=True), 1e-9, 1)
    hit = np.eye(3)[y]
    base = hit.mean(0, keepdims=True)
    brier = float(((P - hit) ** 2).sum(1).mean())
    return {"val_prs": int(len(y)), "val_brier": brier, "val_log_loss": float(-np.log(P[hit == 1]).mean()),
            "val_accuracy": float((P.argmax(1) == y).mean()),
            "val_skill": float(1 - brier / ((base - hit) ** 2).sum(1).mean()),
            "val_calibration_error": calibration_error(P, y)}


def validation_scores(path: str, X: pd.DataFrame, y: np.ndarray, va: np.ndarray, calibration: str = "none") -> dict:
    """Load what was just saved and score the validation rows with it: how good, and that the files round trip.

    With an extra calibration (isotonic or platt), it is fitted on the validation rows and written into the saved
    meta.json, so the bundle the registry gets carries it. The numbers reported are then two-fold cross-fitted
    (each half calibrated by a map fitted on the other half), because a map scored on the rows it was fitted on
    would flatter itself; the saved map is fitted on all of them."""
    from riffle_scorer import bundle as B

    b = B.load(path)
    P, _, _ = B.predict(b, X[va])
    yv = y[va]
    if calibration in (None, "none"):
        return _scores(P, yv)
    if b.meta.get("post_calibration"):
        raise ValueError("the bundle already carries an extra calibration")
    half = np.arange(len(yv)) % 2 == 0
    crossed = np.empty_like(P)
    for fit_on in (half, ~half):
        crossed[~fit_on] = B.apply_post(P[~fit_on], fit_post_calibration(P[fit_on], yv[fit_on], calibration))
    post = fit_post_calibration(P, yv, calibration)
    meta_path = os.path.join(path, "meta.json")
    meta = json.load(open(meta_path, encoding="utf-8"))
    meta["post_calibration"] = post
    json.dump(meta, open(meta_path, "w", encoding="utf-8"), indent=1)
    out = _scores(crossed, yv)
    out["val_skill_before_calibration"] = _scores(P, yv)["val_skill"]
    return out
