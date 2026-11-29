"""
tenant.py - a repo's own model, made from the global champion.

A repo on a paid plan does not get a model of its own from nothing: most repos have a few thousand PRs, which is
too few to fit 161 features on, and a model fitted on them alone would be worse than the global one it replaced.
It gets the global `@champion` continued on its PRs: the same trees, with more rounds learned from this repo at a
lower learning rate, and the calibration refitted on this repo's held-out rows. That is what makes a tenant model
worth having - it knows this repo's habits - without throwing away what 23 repos taught the global model.

What is carried over and what is refitted:

| Piece                     | Tenant run                                                                  |
| ------------------------- | --------------------------------------------------------------------------- |
| features, category levels | the champion's, unchanged: continued training needs the same matrix          |
| LightGBM, XGBoost         | continued for EXTRA_ROUNDS at LEARNING_RATE on this repo's PRs                |
| logistic regression       | kept: its coefficients are a whole-corpus fit, which one repo cannot improve  |
| calibration and blend     | refitted on this repo's held-out rows, which is where most of the gain is     |
| reason model              | continued when the repo has enough goes-nowhere PRs, else kept; recalibrated  |
| post-merge labels         | Platt refitted per label when the repo has enough positives, else the champion's |

Each step falls back to the champion's own version when the repo is too small for it, so a tenant model is never
worse-informed than the model it started from.
"""
from __future__ import annotations

import os

import numpy as np

from riffle_scorer.bundle import BINARY_TASKS, MEMBERS, REASONS, apply_vector, member_scores

from . import train as T

EXTRA_ROUNDS = int(os.environ.get("RIFFLE_TENANT_ROUNDS", 200))
LEARNING_RATE = float(os.environ.get("RIFFLE_TENANT_LEARNING_RATE", 0.02))
MIN_VALIDATION = int(os.environ.get("RIFFLE_TENANT_MIN_VALIDATION", 150))
MIN_REASON_ROWS = int(os.environ.get("RIFFLE_TENANT_MIN_REASON_ROWS", 300))


def _continue_lgb(booster, params, X, y, w):
    import lightgbm as lgb

    return lgb.train(dict(params, learning_rate=LEARNING_RATE), lgb.Dataset(X, y, weight=w), EXTRA_ROUNDS,
                     init_model=booster)


def _continue_xgb(booster, params, X, y, w, rounds):
    import xgboost as xgb

    out = xgb.train(dict(params, eta=LEARNING_RATE),
                    xgb.DMatrix(X, y, weight=w, enable_categorical=True), EXTRA_ROUNDS, xgb_model=booster)
    return out, rounds + EXTRA_ROUNDS


def refine(champion, X, y, d, tr, va, weight, repo, on_step=None) -> dict:
    """The champion's bundle, continued on one repo's PRs. `champion` is a loaded riffle_scorer bundle."""
    wtr = T.OF.repo_weights(repo[tr]) * weight[tr]
    wva = T.OF.repo_weights(repo[va]) * weight[va]
    ytr, yva = y[tr], y[va]
    enough_va = va.sum() >= MIN_VALIDATION and len(set(yva)) == 3
    targets = T.targets(d)
    first = d["ah_n"].fillna(0).to_numpy() == 0
    out = {"encoder": None,
           "heuristic": {kind: ((np.bincount(y[tr & m], minlength=3) + 1) / ((tr & m).sum() + 3)).tolist()
                         for kind, m in (("first_time", first), ("returning", ~first))},
           "seeds": {}, "carried_over": []}

    def kept(what):
        if what not in out["carried_over"]:
            out["carried_over"].append(what)

    for seed, base in champion.seeds.items():
        o = {"outcome": {"models": {}, "cal": {}, "blend": None}, "binary": {}}
        bm = base["outcome"]["models"]
        o["outcome"]["models"]["lgb"] = _continue_lgb(bm["lgb"], T.LGB_OUTCOME, X[tr], ytr, wtr)
        xgb_booster, xgb_rounds = bm["xgb"]
        o["outcome"]["models"]["xgb"] = _continue_xgb(xgb_booster, T.XGB_OUTCOME, X[tr], ytr, wtr, xgb_rounds)
        o["outcome"]["models"]["logreg"] = bm["logreg"]          # a whole-corpus fit; one repo cannot improve it
        o["outcome"]["models"]["dense"] = _dense_of(champion, seed)
        kept("logistic regression")

        Pv = []
        for name in MEMBERS:
            Zv = member_scores(name, o["outcome"]["models"][name], X[va])
            o["outcome"]["cal"][name] = T.fit_vector(Zv, yva, wva) if enough_va else base["outcome"]["cal"][name]
            Pv.append(apply_vector(Zv, o["outcome"]["cal"][name]))
        o["outcome"]["blend"] = T.fit_blend(Pv, yva, wva) if enough_va else base["outcome"]["blend"]
        if not enough_va:
            kept("calibration and blend (too few held-out PRs in this repo)")

        rm, rcal, _, rbase = base["reason"]
        yr = targets["t_reason"].to_numpy()
        rt, rv = tr & np.isfinite(yr), va & np.isfinite(yr)
        if rt.sum() >= MIN_REASON_ROWS:
            rm = _continue_lgb(rm, T.LGB_REASON, X[rt], yr[rt].astype(int),
                               T.OF.repo_weights(repo[rt]) * weight[rt])
            counts = np.bincount(yr[rt].astype(int), weights=weight[rt], minlength=len(REASONS))
            rbase = counts / counts.sum()
        else:
            kept("reason model (too few goes-nowhere PRs in this repo)")
        if rv.sum() >= MIN_VALIDATION // 2 and len(set(yr[rv].astype(int))) > 1:
            rcal = T.fit_vector(rm.predict(X[rv], raw_score=True), yr[rv].astype(int), weight[rv])
        o["reason"] = (rm, rcal, 1.0, rbase)                      # a tenant model knows its repo: no shrink

        for task in BINARY_TASKS:
            b = base["binary"][task]
            v = targets[f"t_{task}"].to_numpy(float)
            bt, bv = tr & np.isfinite(v), va & np.isfinite(v)
            if b[0] == "const" or bv.sum() < 100 or v[bv].sum() < 5:
                o["binary"][task] = b                             # the champion's model or its base rate
                kept(f"{task} label")
                continue
            platt = T.fit_platt(b[0].predict(X[bv], raw_score=True), v[bv], weight[bv])
            rate = float(np.average(v[bt], weights=weight[bt])) if bt.any() else b[3]
            o["binary"][task] = (b[0], platt, 1.0, rate)
        out["seeds"][seed] = o
        if on_step:
            on_step(f"seed {seed}: +{EXTRA_ROUNDS} rounds at lr {LEARNING_RATE}; "
                    f"{'recalibrated' if enough_va else 'kept the champion calibration'}")
    return out


def _dense_of(champion, seed):
    """The logistic regression's matrix spec: from the bundle's meta when it carries one, else from the JSON file
    saved beside the champion's coefficients, which is where the notebook puts it."""
    import json
    import os.path

    in_meta = (champion.meta.get("seeds", {}).get(str(seed)) or {}).get("dense")
    if in_meta:
        return in_meta
    path = os.path.join(champion.path, f"outcome_logreg_s{seed}.json")
    return json.load(open(path, encoding="utf-8"))["dense"]
