"""
service.py - one inference request in, one response out.

Framework-free on purpose: api.py is the HTTP shell around `Scorer.score`, and the tests drive this directly.

Fail open (services/scorer/README.md): a row that cannot be scored comes back as scored=false with a reason, so
the PR still reaches the review queue, unranked and flagged. Only a request that could not reach any model at all
is an error for the caller to retry.
"""
from __future__ import annotations

import os
import time

import numpy as np

from . import bundle as bundle_mod
from . import features as feat
from .registry import ModelNotAvailable, Registry

EXTRACTOR_VERSION = "outcome_features@1"
CLASS_OF = {0: "lands_clean", 1: "lands_after_rework", 2: "goes_nowhere"}
GROUPS = (("outcome", ("p_clean", "p_rework", "p_nowhere")),
          ("nowhere_reason", tuple(f"p_reason_{r}" for r in bundle_mod.REASONS)),
          ("close_reason", tuple(f"p_close_reason_{bundle_mod.CLOSE_NAME[r]}" for r in bundle_mod.REASONS)),
          ("labels", ("p_label_merged", "p_label_rework", "p_label_abandoned", "p_label_duplicate",
                      "p_label_unwanted", "p_label_ci_technical", "p_label_bad", "p_label_revert",
                      "p_label_hotfix", "p_label_szz_bug", "p_label_bad_miner")))


class Scorer:
    """Scores mined feature rows with the model that serves their repo."""

    def __init__(self, registry: Registry | None = None, batch: int = 256, allow_partial: bool | None = None):
        self.registry = registry or Registry()
        self.batch = batch
        self.allow_partial = (os.environ.get("RIFFLE_ALLOW_PARTIAL", "") not in ("", "0", "false")
                              if allow_partial is None else allow_partial)

    def score(self, rows: list[dict], repo: str | None = None, request_id: str | None = None) -> dict:
        """rows -> {"model": ..., "results": [...]}; every row gets a result, in the order it was sent."""
        if not rows:
            return {"request_id": request_id, "model": None, "results": []}
        repo = repo or str(rows[0].get("repo") or "")
        bundle, resolved, bundle_name = self.registry.load(repo)      # ModelNotAvailable: the caller retries

        results: list[dict | None] = [None] * len(rows)
        ok: list[int] = []
        for i, row in enumerate(rows):
            missing = feat.missing_fields(row, bundle.features, self.allow_partial)
            if missing:
                more = f" and {len(missing) - 8} more" if len(missing) > 8 else ""
                results[i] = self._failed(row, f"missing fields: {', '.join(missing[:8])}{more}")
            elif str(row.get("repo") or "") != repo:
                results[i] = self._failed(row, f"repo {row.get('repo')!r} is not this request's repo {repo!r}")
            else:
                ok.append(i)

        for start in range(0, len(ok), self.batch):
            idx = ok[start:start + self.batch]
            t0 = time.perf_counter()
            try:
                d = feat.build([rows[i] for i in idx], bundle.features)
                X = bundle.encoder.transform(d)
                preds = bundle_mod.prediction_columns(*bundle_mod.predict(bundle, X))
            except Exception as err:                                   # noqa: BLE001  fail open, per row
                for i in idx:
                    results[i] = self._failed(rows[i], f"{type(err).__name__}: {err}")
                continue
            latency = (time.perf_counter() - t0) * 1000 / len(idx)
            for j, i in enumerate(idx):
                results[i] = self._scored(rows[i], preds.iloc[j], latency)

        return {"request_id": request_id,
                "model": {"name": resolved.name, "version": resolved.version, "alias": resolved.alias,
                          "bundle": bundle_name, "source": resolved.source, "cached": resolved.cached,
                          "extractor_version": EXTRACTOR_VERSION},
                "results": results}

    # ---------------------------------------------------------------- one row
    @staticmethod
    def _identity(row: dict) -> dict:
        out = {"repo": row.get("repo"), "pr_number": row.get("pr_number")}
        if row.get("head_sha"):
            out["head_sha"] = row["head_sha"]
        return out

    def _failed(self, row: dict, why: str) -> dict:
        return {**self._identity(row), "scored": False, "error": why}

    def _scored(self, row: dict, p, latency_ms: float) -> dict:
        out = {**self._identity(row), "scored": True}
        for group, cols in GROUPS:
            out[group] = {c: round(float(p[c]), 6) for c in cols}
        out["outcome"]["top"] = CLASS_OF[int(np.argmax([p["p_clean"], p["p_rework"], p["p_nowhere"]]))]
        out["latency_ms"] = round(float(latency_ms), 4)
        return out

    def required_fields(self, repo: str) -> dict:
        """What a request for this repo must carry, and which model asked for it."""
        bundle, resolved, bundle_name = self.registry.load(repo)
        fields = feat.required_fields(bundle.features)
        return {"model": {"name": resolved.name, "version": resolved.version, "bundle": bundle_name,
                          "source": resolved.source},
                "required": list(fields), "history": list(feat.history_columns(bundle.features)),
                "derived_here": list(feat.DERIVED),
                "optional": [c for c in feat.OPTIONAL if c not in fields],
                "note": "a value may be null; the key must be there"}

    # ---------------------------------------------------------------- health
    def health(self) -> dict:
        try:
            self.registry.client()
            registry_ok, detail = True, None
        except ModelNotAvailable as err:
            registry_ok, detail = False, str(err)
        except Exception as err:                                       # noqa: BLE001  unreachable registry
            registry_ok, detail = False, f"{type(err).__name__}: {err}"
        return {"status": "ok" if registry_ok else "degraded", "registry": self.registry.tracking_uri,
                "registry_reachable": registry_ok, "detail": detail,
                "global_model": self.registry.global_model, "alias": self.registry.alias,
                "model_template": self.registry.template, "cache_dir": self.registry.cache_dir,
                "extractor_version": EXTRACTOR_VERSION, "loaded": self.registry.loaded()}
