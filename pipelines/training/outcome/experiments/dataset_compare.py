"""
dataset_compare.py - setup G trained on two data releases, scored on one identical test set.

    python dataset_compare.py --old v0.1/dataset_merged.parquet --new v0.2/dataset_merged.parquet --out /tmp/cmp

Built for the dataset v0.2 check (v0.1 minus the 10,495 rows mined with miner 6.x, whose label_revert and
label_hotfix are wrong per miner 7.0.0): does training on the cleaned release make the outcome model worse?

The model code is not copied. The script reads the code cells of ../pipeline.ipynb (the notebook the global-training
job runs) and executes them unchanged, once per release, up to the first split cell; it then makes the splits itself
so that both runs share one test set:

  - The test rows come from the NEW release only (scored rows, i.e. what the notebook evaluates), with the new
    release's features and labels. Both models score exactly the same matrix, so every difference is the training data.
  - by_pr: the notebook's PR-hash split (U_PR < 0.2 is test). by_repo: the notebook's 5 repo folds. by_time: an extra
    time-ordered split (test = scored rows opened in the last 20% of time; train = rows closed before that cut).
  - Training and validation rows are chosen inside each release exactly as the notebook does, minus any PR
    (repo, pr_number) in the test set; the script asserts that no test PR is in either training set.
  - Same hyperparameters, seeds (0, 1, 2), folds and weighting as the notebook. --threads only sets the thread count.

For each release and split it runs the notebook's own evaluation (eval_script.py via run_eval, the "fair view" table
via plain()), then bias_report.py's slices and model_gates.py (and the gates' regression checks with the old release
as the baseline). On top it reports AUROC / average precision / ECE for the outcome classes and the post-merge label
models (bad, bad_miner, revert, hotfix, szz_bug), paired bootstrap intervals for the deltas, per-repo numbers for the
biggest repos, and (by_pr) the old model scored on the old release's own features for the same PRs.

Writes <out>/report.json and <out>/<release>/eval/<split>/... ; prints the report. Needs the outcome-training image's
libraries (numpy, pandas, scipy, scikit-learn, lightgbm, xgboost, matplotlib). Aborts with a partial report when
MemAvailable falls under --min-free-gib.
"""
from __future__ import annotations

import argparse
import ast
import gc
import importlib.util
import json
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
OUTCOME = os.path.dirname(HERE)
TASKS = ("bad", "bad_miner", "revert", "hotfix", "szz_bug")


def mem_available_gib():
    try:
        with open("/proc/meminfo") as fh:
            for line in fh:
                if line.startswith("MemAvailable:"):
                    return int(line.split()[1]) / 2 ** 20
    except OSError:
        pass
    return float("inf")


class LowMemory(RuntimeError):
    pass


def notebook_cells(path):
    nb = json.load(open(path, encoding="utf-8"))
    return ["".join(c["source"]) for c in nb["cells"] if c["cell_type"] == "code"]


def load_release(nb_path, data, out, threads, frac):
    """Executes the notebook's cells up to the first split on one release; returns the namespace."""
    os.environ["RIFFLE_DATA"], os.environ["RIFFLE_OUT"] = data, out
    cells = notebook_cells(nb_path)
    split_at = next(i for i, s in enumerate(cells) if "te = scored & (U_PR < 0.2)" in s)
    ns = {"__name__": "pipeline_nb"}
    for i, src in enumerate(cells[:split_at]):
        exec(compile(src, f"pipeline.ipynb code cell {i}", "exec"), ns)
        if "THREADS =" in src:
            ns["THREADS"] = threads            # the only change: how many threads the boosters use
        if "raw = read_dataset(DATA)" in src and frac < 1:
            h = ns["h"]
            ns["raw"] = ns["raw"][[h(r.lower(), "fast") < frac for r in ns["raw"]["repo"]]].reset_index(drop=True)
    for src in cells[split_at:]:              # later helpers (plain): definitions only, nothing that trains
        tree = ast.parse(src)
        defs = [n for n in tree.body if isinstance(n, ast.FunctionDef)]
        if defs:
            exec(compile(ast.Module(body=defs, type_ignores=[]), "pipeline.ipynb defs", "exec"), ns)
    ns["raw"] = None
    gc.collect()
    return ns


def keys(ns, mask=None):
    d = ns["d"]
    idx = d.index if mask is None else d.index[mask]
    return list(zip(d.loc[idx, "repo"].str.lower(), d.loc[idx, "pr_number"].astype(int)))


def in_keys(ns, keyset):
    import numpy as np
    return np.array([k in keyset for k in keys(ns)])


def splits(new, old, which, folds):
    """{split: [(label, test mask in NEW, {release: (train, val, reason_lam)})]}"""
    import numpy as np
    out = {}
    if "by_pr" in which:
        te = new["scored"] & (new["U_PR"] < 0.2)
        parts = {}
        for name, ns in (("new", new), ("old", old)):
            rest = ns["train_ok"] & (ns["U_PR"] >= 0.2)
            parts[name] = (rest & (ns["U_VAL"] >= 0.15), rest & (ns["U_VAL"] < 0.15), 1.0)
        out["by_pr"] = [("by PR", te, parts)]
    if "by_time" in which:
        t_open = new["d"]["t_open"].to_numpy()
        cut = float(np.quantile(t_open[new["scored"]], 0.8))
        te = new["scored"] & (t_open >= cut)
        parts = {}
        for name, ns in (("new", new), ("old", old)):
            rest = ns["train_ok"] & (ns["d"]["t_close"].to_numpy() < cut)
            parts[name] = (rest & (ns["U_VAL"] >= 0.15), rest & (ns["U_VAL"] < 0.15), 1.0)
        out["by_time"] = [(f"by time (test opened from {time.strftime('%Y-%m-%d', time.gmtime(cut))})", te, parts)]
    if "by_repo" in which:
        out["by_repo"] = []
        for k in range(folds):
            te = new["scored"] & (new["FOLD"] == k)
            parts = {}
            for name, ns in (("new", new), ("old", old)):
                rest = ns["train_ok"] & (ns["FOLD"] != k)
                REPO = ns["REPO"]
                reps = sorted(set(REPO[rest]), key=lambda r: ns["h"](r, f"val{k}"))
                va = rest & np.isin(REPO, reps[:max(2, round(0.15 * len(reps)))])
                parts[name] = (rest & ~va, va, ns["REASON_SHRINK_NEW_REPOS"])
            out["by_repo"].append((f"fold {k}", te, parts))
    return out


def avg_seeds(T, cols):
    import numpy as np
    s = T["seed"].nunique()
    return T[cols].to_numpy(float).reshape(s, len(T) // s, len(cols)).mean(0)


def ece(y, p, bins=15):
    import numpy as np
    o = np.argsort(p, kind="stable")
    e = 0.0
    for b in np.array_split(o, bins):
        if len(b):
            e += len(b) * abs(p[b].mean() - y[b].mean())
    return e / len(y)


def label_metrics(y, p):
    from sklearn.metrics import average_precision_score, roc_auc_score
    import numpy as np
    ok = np.isfinite(y)
    y, p = y[ok], p[ok]
    pos = int(y.sum())
    if pos == 0 or pos == len(y):
        return dict(n=int(len(y)), positives=pos)
    return dict(n=int(len(y)), positives=pos, auroc=float(roc_auc_score(y, p)),
                pr_auc=float(average_precision_score(y, p)), base_rate=float(y.mean()),
                ece=float(ece(y, p)), brier=float(np.mean((p - y) ** 2)))


def all_metrics(T, rows):
    """AUROC / PR-AUC / ECE per outcome class and per post-merge label, seed-averaged per PR."""
    import numpy as np
    P = avg_seeds(T, ["p_clean", "p_rework", "p_nowhere"])
    y = rows["y"].to_numpy()
    m = {}
    for i, c in enumerate(("clean", "rework", "nowhere")):
        m[f"outcome_{c}"] = label_metrics((y == i).astype(float), P[:, i])
    m["outcome_brier"] = float(((P - np.eye(3)[y]) ** 2).sum(1).mean())
    m["outcome_accuracy"] = float(np.mean(P.argmax(1) == y))
    B = avg_seeds(T, [f"p_label_{t}" for t in TASKS])
    for j, t in enumerate(TASKS):
        m[f"label_{t}"] = label_metrics(rows[f"t_{t}"].to_numpy(float), B[:, j])
    return m, P, B


def bootstrap(y, rows, Pa, Pb, Ba, Bb, B=200, seed=0):
    """Paired bootstrap over test PRs: 95% interval of (new - old) for the main numbers."""
    from sklearn.metrics import average_precision_score, roc_auc_score
    import numpy as np
    rng = np.random.default_rng(seed)
    n = len(y)
    Y3 = np.eye(3)[y]
    out = {}
    stats = {f"outcome_{c}_auroc": [] for c in ("clean", "rework", "nowhere")}
    stats["outcome_brier"] = []
    lab = {t: rows[f"t_{t}"].to_numpy(float) for t in TASKS}
    for t in TASKS:
        stats[f"label_{t}_auroc"], stats[f"label_{t}_pr_auc"] = [], []
    for _ in range(B):
        i = rng.integers(0, n, n)
        for k, c in enumerate(("clean", "rework", "nowhere")):
            yy = y[i] == k
            stats[f"outcome_{c}_auroc"].append(roc_auc_score(yy, Pb[i, k]) - roc_auc_score(yy, Pa[i, k]))
        stats["outcome_brier"].append(((Pb[i] - Y3[i]) ** 2).sum(1).mean() - ((Pa[i] - Y3[i]) ** 2).sum(1).mean())
        for j, t in enumerate(TASKS):
            yl = lab[t][i]
            ok = np.isfinite(yl)
            if ok.sum() == 0 or yl[ok].sum() in (0, ok.sum()):
                continue
            stats[f"label_{t}_auroc"].append(roc_auc_score(yl[ok], Bb[i, j][ok]) - roc_auc_score(yl[ok], Ba[i, j][ok]))
            stats[f"label_{t}_pr_auc"].append(average_precision_score(yl[ok], Bb[i, j][ok])
                                              - average_precision_score(yl[ok], Ba[i, j][ok]))
    for k, v in stats.items():
        if v:
            out[k] = [float(np.percentile(v, 2.5)), float(np.percentile(v, 97.5))]
    return out


def per_repo(rows, y, Pa, Pb, min_prs=300):
    from sklearn.metrics import roc_auc_score
    import numpy as np
    out = []
    Y3 = np.eye(3)[y]
    repo = rows["repo"].to_numpy()
    for r in sorted(set(repo), key=lambda r: -(repo == r).sum()):
        s = repo == r
        if s.sum() < min_prs:
            continue
        row = dict(repo=r, prs=int(s.sum()))
        for tag, P in (("old", Pa), ("new", Pb)):
            au = [roc_auc_score(y[s] == k, P[s, k]) for k in range(3) if 0 < (y[s] == k).sum() < s.sum()]
            row[f"{tag}_macro_auroc"] = float(np.mean(au)) if au else None
            row[f"{tag}_brier"] = float(((P[s] - Y3[s]) ** 2).sum(1).mean())
        out.append(row)
    return out


def summary_md(report):
    """The report as markdown tables: old, new, new - old and the paired bootstrap interval, per split."""
    def f(v, nd=4):
        return "-" if v is None else f"{v:.{nd}f}"
    out = []
    for split, r in report.get("splits", {}).items():
        o, n = r["old"], r["new"]
        out.append(f"### {split}\n")
        out.append("; ".join(f"{p['part']}: test {p['test_prs']:,}, train old {p['old_train']:,} / new {p['new_train']:,}"
                             for p in r["parts"]) + "\n")
        out.append("| metric | old (v0.1) | cleaned (v0.2) | delta | 95% interval of delta |")
        out.append("|---|---|---|---|---|")
        bs = r.get("bootstrap_new_minus_old", {})

        def row(name, a, b, key=None, nd=4):
            iv = bs.get(key) if key else None
            dv = None if a is None or b is None else b - a
            out.append(f"| {name} | {f(a, nd)} | {f(b, nd)} | {'-' if dv is None else f'{dv:+.{nd}f}'} | "
                       f"{'-' if not iv else f'{iv[0]:+.4f} .. {iv[1]:+.4f}'} |")
        es_o = (o.get("eval_script") or {}).get("metrics") or {}
        es_n = (n.get("eval_script") or {}).get("metrics") or {}
        row("eval_script skill", es_o.get("skill"), es_n.get("skill"))
        row("eval_script calibration error", es_o.get("calibration_error"), es_n.get("calibration_error"))
        fo, fn = o["fair_view"].get("exact", {}), n["fair_view"].get("exact", {})
        row("fair-view skill (exact)", fo.get("skill"), fn.get("skill"))
        row("fair-view accuracy (exact)", fo.get("accuracy"), fn.get("accuracy"))
        row("outcome Brier (lower is better)", o["metrics"]["outcome_brier"], n["metrics"]["outcome_brier"],
            "outcome_brier")
        for c in ("clean", "rework", "nowhere"):
            mo, mn = o["metrics"][f"outcome_{c}"], n["metrics"][f"outcome_{c}"]
            row(f"AUROC {c}", mo.get("auroc"), mn.get("auroc"), f"outcome_{c}_auroc")
            row(f"PR-AUC {c}", mo.get("pr_auc"), mn.get("pr_auc"))
            row(f"ECE {c}", mo.get("ece"), mn.get("ece"))
        for t in TASKS:
            mo, mn = o["metrics"][f"label_{t}"], n["metrics"][f"label_{t}"]
            tag = f"label {t} (n {mo.get('n', 0):,}, pos {mo.get('positives', 0):,})"
            row(f"{tag} AUROC", mo.get("auroc"), mn.get("auroc"), f"label_{t}_auroc")
            row(f"{tag} PR-AUC", mo.get("pr_auc"), mn.get("pr_auc"), f"label_{t}_pr_auc")
            row(f"{tag} ECE", mo.get("ece"), mn.get("ece"))
        so, sn = o.get("fair_skill_exact_per_seed"), n.get("fair_skill_exact_per_seed")
        if so and sn:
            out.append(f"\nFair-view skill per seed: old {[round(x, 4) for x in so]}, new {[round(x, 4) for x in sn]}.")
        if r.get("old_model_own_features"):
            m = r["old_model_own_features"]
            out.append(f"\nOld model on the old release's own features for the same {m['prs']:,} PRs: Brier "
                       f"{m['outcome_brier']:.4f}, AUROC clean / rework / nowhere "
                       f"{m['outcome_clean'].get('auroc', 0):.4f} / {m['outcome_rework'].get('auroc', 0):.4f} / "
                       f"{m['outcome_nowhere'].get('auroc', 0):.4f}.")
        if r.get("per_repo"):
            out.append("\n| repo | test PRs | macro AUROC old | new | delta | Brier old | new | delta |")
            out.append("|---|---|---|---|---|---|---|---|")
            for p in r["per_repo"]:
                out.append(f"| {p['repo']} | {p['prs']:,} | {f(p['old_macro_auroc'])} | {f(p['new_macro_auroc'])} | "
                           f"{p['new_macro_auroc'] - p['old_macro_auroc']:+.4f} | {f(p['old_brier'])} | "
                           f"{f(p['new_brier'])} | {p['new_brier'] - p['old_brier']:+.4f} |")
        out.append("")
    g = report.get("gates")
    if g:
        out.append("### Gates (model_gates.py)\n")
        out.append("| area | check | old | cleaned | limit |")
        out.append("|---|---|---|---|---|")
        def cell(x):
            return x["result"] if str(x["value"]) == x["result"] else f"{x['value']} {x['result']}"
        for a_, b_ in zip(g["old"], g["new"]):
            out.append(f"| {a_['area']} | {a_['check']} | {cell(a_)} | {cell(b_)} | {a_['limit']} |")
        out.append("\nRegression checks, cleaned against old as the baseline:\n")
        for x in g["new_vs_old_baseline"]:
            out.append(f"- {x['area']}: {x['check']} {x['value']} (limit {x['limit']}): {x['result']}")
    return "\n".join(out) + "\n"


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[1])
    ap.add_argument("--old", required=True, help="dataset_merged.parquet of the old release (v0.1)")
    ap.add_argument("--new", required=True, help="dataset_merged.parquet of the cleaned release (v0.2)")
    ap.add_argument("--out", required=True)
    ap.add_argument("--notebook", default=os.path.join(OUTCOME, "pipeline.ipynb"))
    ap.add_argument("--splits", default="by_pr,by_time,by_repo")
    ap.add_argument("--threads", type=int, default=4)
    ap.add_argument("--repo-frac", type=float, default=1.0, help="smoke test: keep repos with hash < frac")
    ap.add_argument("--seeds", default="0,1,2", help="the notebook uses 0,1,2; fewer only for a smoke test")
    ap.add_argument("--min-free-gib", type=float, default=1.5)
    ap.add_argument("--summary", action="store_true", help="only print <out>/report.json as markdown tables")
    a = ap.parse_args(argv)
    if a.summary:
        print(summary_md(json.load(open(os.path.join(a.out, "report.json")))))
        return

    os.environ.setdefault("RIFFLE_EVAL_SCRIPT", os.path.abspath(os.path.join(OUTCOME, "..", "..", "evaluation",
                                                                            "eval_script.py")))
    os.environ.setdefault("RIFFLE_SAMPLE_OUTPUT", os.path.join(OUTCOME, "tools", "sample_output.csv"))
    import numpy as np
    import pandas as pd
    sys.path.insert(0, OUTCOME)
    spec = importlib.util.spec_from_file_location("bias_report", os.path.join(OUTCOME, "bias_report.py"))
    BR = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(BR)
    import model_gates as MG

    seeds = [int(s) for s in a.seeds.split(",")]
    which = a.splits.split(",")
    report = {"old": a.old, "new": a.new, "seeds": seeds, "threads": a.threads, "repo_frac": a.repo_frac,
              "versions": {}, "splits": {}}
    for mod in ("numpy", "pandas", "scipy", "sklearn", "lightgbm", "xgboost"):
        report["versions"][mod] = __import__(mod).__version__
    os.makedirs(a.out, exist_ok=True)

    def save():
        json.dump(report, open(os.path.join(a.out, "report.json"), "w"), indent=1, default=str)

    def check_mem(where):
        free = mem_available_gib()
        print(f"[mem] {where}: {free:.2f} GiB available", flush=True)
        if free < a.min_free_gib:
            report["aborted"] = f"MemAvailable {free:.2f} GiB < {a.min_free_gib} at {where}"
            save()
            raise LowMemory(report["aborted"])

    t0 = time.time()
    ns = {}
    for name, path in (("new", a.new), ("old", a.old)):
        check_mem(f"before loading {name}")
        ns[name] = load_release(a.notebook, path, os.path.join(a.out, name), a.threads, a.repo_frac)
        ns[name]["SEEDS"] = seeds
        d = ns[name]["d"]
        report[f"{name}_rows"] = int(len(d))
        report[f"{name}_scored"] = int(ns[name]["scored"].sum())
        report[f"{name}_train_ok"] = int(ns[name]["train_ok"].sum())
        print(f"{name}: {len(d):,} PRs loaded and prepared ({time.time() - t0:.0f}s)", flush=True)
    new, old = ns["new"], ns["old"]
    mv = new["d"]["miner_version"].astype(str).str.split(".").str[0].astype(int)
    assert (mv >= 7).all(), "the new release still holds rows mined before 7.0.0"
    report["old_rows_pre_7"] = int((old["d"]["miner_version"].astype(str).str.split(".").str[0].astype(int) < 7).sum())
    folds = new["FOLDS"]

    plan = splits(new, old, which, folds)
    Xnew = {}
    for split in which:
        res = {"parts": [], "tables": {}}
        tables = {"old": [], "new": []}
        test_rows, train_union = [], {"old": None, "new": None}
        for label, te, parts in plan[split]:
            if not te.any():                      # only on a --repo-frac smoke test: a fold without repos
                continue
            test_keys = set(keys(new, te))
            idx = np.flatnonzero(te)
            info = {"part": label, "test_prs": int(te.sum())}
            for rel in ("old", "new"):
                r = ns[rel]
                tr, va, lam = parts[rel]
                leak = in_keys(r, test_keys)
                tr, va = tr & ~leak, va & ~leak
                assert not (set(keys(r, tr | va)) & test_keys), "a test PR is in a training set"
                info[f"{rel}_train"], info[f"{rel}_val"] = int(tr.sum()), int(va.sum())
                info[f"{rel}_excluded_as_test"] = int((parts[rel][0] | parts[rel][1])[leak].sum())
                hs = set(new["d"].loc[idx, "head_sha"].dropna())
                info[f"{rel}_train_sharing_test_head_sha"] = int(r["d"].loc[tr | va, "head_sha"].isin(hs).sum())
                train_union[rel] = (tr | va) if train_union[rel] is None else (train_union[rel] | tr | va)
                check_mem(f"{split} {label} {rel} before training")
                t1 = time.time()
                b = r["fit_bundle"](None, tr, va, seeds, f"{rel} {split} {label}", reason_lam=lam)
                info[f"{rel}_fit_seconds"] = round(time.time() - t1)
                # both models score the NEW release's rows and features: one identical test matrix
                X = b["encoder"].transform(new["d"])
                tables[rel].append(new["scored_table"](b, X, idx, seeds))
                if split == "by_pr" and rel == "old":     # also: the old model on the old release's own features
                    pos = pd.Series(np.arange(len(old["d"])), index=pd.MultiIndex.from_tuples(keys(old)))
                    own = pos.reindex(pd.MultiIndex.from_tuples(keys(new, te))).to_numpy()
                    have = ~np.isnan(own)
                    Xo = b["encoder"].transform(old["d"])
                    To = old["scored_table"](b, Xo, own[have].astype(int), seeds)
                    rows_own = new["d"].loc[idx[have]].reset_index(drop=True)
                    res["old_model_own_features"] = dict(prs=int(have.sum()), **all_metrics(To, rows_own)[0])
                    del Xo, To
                del b, X
                gc.collect()
            res["parts"].append(info)
            test_rows.append(idx)
            print(json.dumps(info), flush=True)
        idx = np.concatenate(test_rows)
        rows = new["d"].loc[idx].reset_index(drop=True)
        y = rows["y"].to_numpy()
        T, P, Bl = {}, {}, {}
        for rel in ("old", "new"):
            # seed-major order within each part; re-stack so all parts share one seed-major layout
            T[rel] = pd.concat([pd.concat([t[t["seed"] == s] for t in tables[rel]]) for s in seeds],
                               ignore_index=True)
            m, P[rel], Bl[rel] = all_metrics(T[rel], rows)
            r = ns[rel]
            S = r["run_eval"](T[rel], split, np.flatnonzero(train_union[rel]))
            fair = r["plain"](T[rel], train_union[rel])
            res[rel] = {"metrics": m, "fair_view": fair.round(5).to_dict(orient="index"),
                        "eval_script": None if S is None else {
                            "metrics": S.get("metrics"), "checklist": S.get("checklist"),
                            "other_labels": S.get("other_labels")}}
            per_seed = []
            for s in seeds:
                per_seed.append(float(r["plain"](T[rel][T[rel]["seed"] == s], train_union[rel]).loc["exact", "skill"]))
            res[rel]["fair_skill_exact_per_seed"] = per_seed
        res["bootstrap_new_minus_old"] = bootstrap(y, rows, P["old"], P["new"], Bl["old"], Bl["new"])
        if split == "by_pr":
            res["per_repo"] = per_repo(rows, y, P["old"], P["new"])
        report["splits"][split] = res
        save()
        print(f"==== {split} done ({time.time() - t0:.0f}s)", flush=True)
        del T, P, Bl, tables
        gc.collect()

    if "by_pr" in which and "by_repo" in which:
        slices = BR.slice_columns(pd.read_parquet(a.new))         # one slicing (the new release) for both
        report["gates"] = {}
        for rel in ("old", "new"):
            BR.HERE = os.path.join(a.out, rel)
            for split in ("by_pr", "by_repo"):
                BR.report(split, slices, os.path.join(a.out, rel, "eval", split, "bias"))
            rows_g = MG.run_gates(os.path.join(a.out, rel, "eval"))
            report["gates"][rel] = rows_g
            print(MG.as_markdown(rows_g, not any(x["result"] == "FAIL" for x in rows_g)))
        rows_g = MG.run_gates(os.path.join(a.out, "new", "eval"), os.path.join(a.out, "old", "eval"))
        report["gates"]["new_vs_old_baseline"] = [x for x in rows_g if x["area"].startswith("regression")]
        print(MG.as_markdown(report["gates"]["new_vs_old_baseline"], True))
    report["seconds"] = round(time.time() - t0)
    save()
    with open(os.path.join(a.out, "summary.md"), "w") as fh:
        fh.write(summary_md(report))
    print(summary_md(report))
    print("==== REPORT", os.path.join(a.out, "report.json"))


if __name__ == "__main__":
    try:
        main()
    except LowMemory as e:
        print(f"stopped: {e}")
        sys.exit(3)
