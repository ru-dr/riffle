"""
The service and the notebook must give the same probabilities for the same PR.

bundle.py is the notebook's scoring path lifted out of pipeline.ipynb. Nothing stops the two drifting apart except
this test: it scores PRs the notebook already scored, through the service, and compares every probability column.

It needs the model files and the data, so it is skipped unless both are set:

    RIFFLE_MODELS=.../pipelines/training/outcome/models
    RIFFLE_DATA=.../dataset_merged.parquet
    RIFFLE_PARITY_PREDICTIONS=.../outcome/predictions/in_sample_seen_repos.csv   (the notebook's own output)
    python -m pytest services/scorer/tests/test_parity.py -q
"""
from __future__ import annotations

import os
import sys

import numpy as np
import pandas as pd
import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from riffle_scorer import bundle as B  # noqa: E402
from riffle_scorer import features as F  # noqa: E402
from riffle_scorer.service import Scorer  # noqa: E402

MODELS, DATA = os.environ.get("RIFFLE_MODELS"), os.environ.get("RIFFLE_DATA")
PREDICTIONS = os.environ.get("RIFFLE_PARITY_PREDICTIONS")
ROWS = int(os.environ.get("RIFFLE_PARITY_ROWS", 200))
TOLERANCE = 1e-6                  # the JSON keeps 6 decimals, so this is the most the two paths may differ by

pytestmark = pytest.mark.skipif(not (MODELS and DATA and PREDICTIONS),
                                reason="set RIFFLE_MODELS, RIFFLE_DATA and RIFFLE_PARITY_PREDICTIONS")


def _read(path):
    if path.endswith(".zip"):
        import io
        import zipfile

        with zipfile.ZipFile(path) as z:
            name = next(n for n in z.namelist() if n.endswith("dataset_merged.parquet"))
            return pd.read_parquet(io.BytesIO(z.read(name)))
    return pd.read_parquet(path)


def test_the_service_reproduces_the_notebooks_predictions():
    import outcome_features as OF

    want = pd.read_csv(PREDICTIONS).head(ROWS)
    bundle = B.load(os.path.join(MODELS, "seen_repos"))
    built = OF.build_features(_read(DATA))                 # the whole table: real history, as the notebook had it
    key = ["repo", "pr_number"]
    picked = built.merge(want[key], on=key, how="inner").drop_duplicates(key)
    assert len(picked) >= min(ROWS, len(want)) * 0.9, "the predictions and the dataset do not line up"

    hist = F.history_columns(bundle.features)
    carry = [c for c in picked.columns if c in set(bundle.features) | set(F.REQUIRED) | set(F.OPTIONAL)]
    rows = [{**{c: r[c] for c in carry}, **{c: r[c] for c in hist}} for _, r in picked.iterrows()]

    scorer = Scorer.__new__(Scorer)          # no registry: the bundle is already on disk
    scorer.batch = 256
    scorer.registry = type("R", (), {"load": staticmethod(lambda repo: (
        bundle, type("V", (), dict(name="parity", version="0", alias="champion", source="global",
                                   path=MODELS, cached=True))(), "seen_repos"))})()
    by_repo: dict[str, list[dict]] = {}
    for row in rows:
        by_repo.setdefault(str(row["repo"]), []).append(row)

    got = {}
    for repo, group in by_repo.items():
        for res in scorer.score(group, repo=repo)["results"]:
            assert res["scored"], res.get("error")
            flat = {**res["outcome"], **res["nowhere_reason"], **res["close_reason"], **res["labels"]}
            got[(res["repo"], int(res["pr_number"]))] = flat

    columns = [c for c in want.columns if c.startswith("p_")]
    worst, where = 0.0, None
    for _, w in want.iterrows():
        g = got.get((w["repo"], int(w["pr_number"])))
        if g is None:
            continue
        for c in columns:
            if c in g and np.isfinite(w[c]):
                gap = abs(float(g[c]) - float(w[c]))
                if gap > worst:
                    worst, where = gap, (w["repo"], int(w["pr_number"]), c)
    assert where is not None, "no PR matched between the two files"
    assert worst <= TOLERANCE, f"largest difference {worst:.2e} at {where}"
