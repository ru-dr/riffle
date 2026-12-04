"""
health.py - the daily model health check (ADR 0037): drift, live calibration and skill, and what follows from them.

    python health.py                     # show what it measured; writes nothing
    python health.py --apply             # write model_health rows and the MLflow tags (the daily CronJob)

For every active tenant (listed through the riffle_lifecycle role) and each of its repos scored lately, under
row-level security (app.tenant_id set per transaction), it measures and writes one model_health row for the
version serving that repo:

  drift      (org_config monitoring.drift) PSI of the predicted outcomes (first score of each PR) and of the
             model's most important inputs (eval/by_repo/shap/shap_importance.csv, built from the tenant's
             mined_prs rows with outcome_features.build_features), the last window_days against the reference_days
             before them. Fewer than min_prs PRs on either side: null, not a pass.
  live       (org_rules model.lifecycle.auto_rollback.window_days) skill, Brier and calibration error of the
             first scores whose outcome (mined_prs.outcome_3class, written by the outcome labeller) is known.
  status     ok | warn | drift | insufficient_data (lifecycle.health_status).
  retrain    'drift' or 'schedule' for a repo whose tenant has repo models (plan_entitlements.repo_model), from
             lifecycle.retrain; the trainer's retrain job (services/trainer, python -m riffle_trainer.retrain)
             runs today's.
  rollback   for a repo's own model, the tenant's auto_rollback rule on the live numbers (lifecycle.rollback_reason).

It also writes the live numbers on the serving MLflow version (live_skill, live_outcomes, live_calibration_error,
live_checked_at) and, on each repo model, the tenant's promotion and rollback rules (registered-model tag
riffle_lifecycle), which is what promote.py reads: promote.py stays the only writer of @champion. The global
model's live numbers are pooled over every tenant; one tenant's settings never roll it back.

Settings: RIFFLE_DB_DSN (Postgres), MLFLOW_TRACKING_URI, RIFFLE_GLOBAL_MODEL, RIFFLE_DRIFT_FEATURES (how many of the
most important inputs get a PSI; default 20). Needs psycopg, pandas and mlflow-skinny.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone

import numpy as np
import pandas as pd

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [HERE, os.path.dirname(HERE)]
import lifecycle as L  # noqa: E402

GLOBAL_MODEL = os.environ.get("RIFFLE_GLOBAL_MODEL", "riffle-outcome-setup-g")
PROB = ("p_lands_clean", "p_lands_after_rework", "p_goes_nowhere")
IMPORTANCE = os.path.join(HERE, "eval", "by_repo", "shap", "shap_importance.csv")
N_FEATURES = int(os.environ.get("RIFFLE_DRIFT_FEATURES", "20"))
POLICY_TAG = "riffle_lifecycle"
DAY = 86400


def top_features(path: str = IMPORTANCE, n: int = N_FEATURES) -> list[str]:
    """The model's most important inputs, from the SHAP report the training run commits. None found: no feature PSI
    (the predicted outcomes still get theirs)."""
    try:
        return pd.read_csv(path)["feature"].astype(str).head(n).tolist()
    except (OSError, KeyError, ValueError):
        return []


# ---------------------------------------------------------------- measuring one repo
@dataclass
class Window:
    now: datetime
    drift: dict
    lifecycle: dict

    @property
    def start(self):
        return self.now - timedelta(days=int(self.drift["window_days"]))

    @property
    def reference_start(self):
        return self.start - timedelta(days=int(self.drift["reference_days"]))

    @property
    def outcome_start(self):
        return self.now - timedelta(days=int(self.lifecycle["auto_rollback"]["window_days"]))

    @property
    def horizon(self):
        return min(self.reference_start, self.outcome_start)


@dataclass
class Measured:
    row: dict
    live_P: np.ndarray = field(default_factory=lambda: np.zeros((0, 3)))
    live_y: np.ndarray = field(default_factory=lambda: np.zeros(0, int))


def outcome_codes(s: pd.Series) -> np.ndarray:
    return s.map({c: i for i, c in enumerate(L.CLASSES)}).fillna(-1).astype(int).to_numpy()


def measure_repo(repo: str, scores: pd.DataFrame, features: pd.DataFrame | None, w: Window,
                 feature_names: list[str], validation_skill=None) -> Measured | None:
    """One repo's numbers. `scores`: the first score of each of the repo's PRs since the horizon (model_version,
    scored_at, the three probabilities, outcome); `features`: the tenant's mined rows of the repo with features
    built, or None. None when the repo had no score since the horizon."""
    if scores.empty:
        return None
    s = scores.sort_values("scored_at")
    at = pd.to_datetime(s["scored_at"], utc=True)
    in_window = (at >= w.start).to_numpy()
    in_ref = ((at >= w.reference_start) & (at < w.start)).to_numpy()
    recent = s[in_window] if in_window.any() else s
    serving = str(recent["model_version"].iloc[-1])               # the version scoring the repo now
    min_prs = int(w.drift["min_prs"])

    prediction_psi = None
    if w.drift["enabled"] and in_window.sum() >= min_prs and in_ref.sum() >= min_prs:
        vals = [L.psi(s.loc[in_ref, c].to_numpy(float), s.loc[in_window & (s["model_version"] == serving).to_numpy(),
                                                              c].to_numpy(float), min_n=min_prs) for c in PROB]
        vals = [v for v in vals if v is not None]
        prediction_psi = max(vals) if vals else None

    feature_psi = {}
    if w.drift["enabled"] and features is not None and not features.empty and feature_names:
        made = pd.to_datetime(features["created_at"], utc=True)
        f_win, f_ref = features[(made >= w.start).to_numpy()], features[((made >= w.reference_start) &
                                                                        (made < w.start)).to_numpy()]
        for c in feature_names:
            if c in features.columns:
                v = L.psi(f_ref[c].tolist(), f_win[c].tolist(), min_n=min_prs)
                if v is not None:
                    feature_psi[c] = round(v, 6)
    feature_psi = dict(sorted(feature_psi.items(), key=lambda kv: -kv[1])[:10])

    live = s[(at >= w.outcome_start).to_numpy() & (s["model_version"] == serving).to_numpy()]
    y = outcome_codes(live["outcome"]) if "outcome" in live else np.zeros(0, int)
    known = y >= 0
    P, y = live.loc[known, list(PROB)].to_numpy(float), y[known]
    live_skill, live_brier = L.skill(P, y)
    live_ece = L.calibration_error(P, y)
    policy = w.lifecycle["auto_rollback"]
    status, reasons = L.health_status(w.drift, prediction_psi, max(feature_psi.values()) if feature_psi else None,
                                      live_ece, int(len(y)), int(policy["min_outcomes"]),
                                      w.lifecycle["promotion"]["calibration_limit"])
    if len(y) < int(policy["min_outcomes"]):
        reasons.append(f"{len(y)} of {policy['min_outcomes']} outcomes needed for live skill")
    name, _, _ = L.split_version(serving)
    return Measured(row={
        "repo": repo, "model_name": name, "model_version": serving, "status": status, "reasons": reasons,
        "window_days": int(w.drift["window_days"]), "reference_days": int(w.drift["reference_days"]),
        "n_window": int(in_window.sum()), "n_reference": int(in_ref.sum()),
        "prediction_psi": prediction_psi, "max_feature_psi": max(feature_psi.values()) if feature_psi else None,
        "feature_psi": feature_psi or None, "outcome_window_days": int(policy["window_days"]),
        "n_outcomes": int(len(y)), "live_skill": live_skill, "live_brier": live_brier,
        "live_calibration_error": live_ece, "validation_skill": validation_skill,
        "retrain_reason": None, "rollback_reason": None}, live_P=P, live_y=y)


# ---------------------------------------------------------------- the registry
class Registry:
    """What health.py asks MLflow. `client` is replaced in tests."""

    def __init__(self, client):
        self.client = client

    def version_tags(self, name: str, version: str) -> dict:
        try:
            return dict(self.client.get_model_version(name, version).tags or {})
        except Exception:  # noqa: BLE001  deleted or never registered
            return {}

    def last_trained(self, name: str) -> float | None:
        """Seconds since the epoch of the newest version of `name`, or None when it has none."""
        try:
            got = self.client.search_model_versions(f"name='{name}'", max_results=200)
        except Exception:  # noqa: BLE001  no such model
            return None
        stamps = [int(v.creation_timestamp) / 1000 for v in got]
        return max(stamps) if stamps else None

    def tag_version(self, name: str, version: str, tags: dict):
        for k, v in tags.items():
            self.client.set_model_version_tag(name, version, k, "" if v is None else str(v))

    def tag_model(self, name: str, key: str, value: str):
        try:
            self.client.set_registered_model_tag(name, key, value)
        except Exception:  # noqa: BLE001  the model is not registered (yet): nothing to set
            pass


def validation_skill(tags: dict, bundle: str) -> float | None:
    for key in (f"{bundle}_val_skill", "seen_repos_val_skill", "new_repos_val_skill", "by_repo_skill"):
        try:
            return float(tags[key])
        except (KeyError, TypeError, ValueError):
            continue
    return None


# ---------------------------------------------------------------- Postgres
def _doc(v) -> dict:
    """A stored settings document as a dict; anything unreadable is {} (the defaults), as the scorer fails open."""
    if isinstance(v, (str, bytes)):
        try:
            v = json.loads(v)
        except ValueError:
            return {}
    return v if isinstance(v, dict) else {}


class Store:
    """Reads and writes as one tenant at a time. `connect` is replaced in tests."""

    def __init__(self, dsn: str | None = None):
        self.dsn = dsn or os.environ.get("RIFFLE_DB_DSN")

    def connect(self):
        import psycopg

        if not self.dsn:
            raise SystemExit("RIFFLE_DB_DSN is required")
        return psycopg.connect(self.dsn, connect_timeout=10)

    def _query(self, sql, params=(), tenant_id=None) -> pd.DataFrame:
        with self.connect() as conn:
            if tenant_id is not None:
                conn.execute("SELECT set_config('app.tenant_id', %s, true)", (str(tenant_id),))
            cur = conn.execute(sql, params)
            cols = [c.name for c in cur.description]
            return pd.DataFrame(cur.fetchall(), columns=cols)

    def tenants(self) -> list[str]:
        # No app.tenant_id: only the riffle_lifecycle policy answers, with the active tenants.
        return self._query("SELECT tenant_id FROM tenants WHERE status = 'active' ORDER BY tenant_id")[
            "tenant_id"].astype(str).tolist()

    def settings(self, tenant_id) -> tuple[dict, dict]:
        """(org_rules, org_config) as stored in tenant_settings: `rules` (20261208000001) and `config`, the document
        the dashboard's Settings page writes (ADR 0036). No row or null: {}, every key at its default."""
        got = self._query("SELECT rules, config FROM tenant_settings WHERE tenant_id = %s", (tenant_id,), tenant_id)
        if got.empty:
            return {}, {}
        return _doc(got.iloc[0]["rules"]), _doc(got.iloc[0]["config"])

    def repo_models(self, tenant_id) -> bool:
        got = self._query("SELECT e.repo_model FROM plan_entitlements e JOIN tenants t ON t.plan = e.plan "
                          "WHERE t.tenant_id = %s", (tenant_id,), tenant_id)
        return bool(len(got) and got.iloc[0, 0])

    def first_scores(self, tenant_id, since) -> pd.DataFrame:
        """The first ranked score of each PR since `since`, with the PR's outcome when the labeller has it."""
        return self._query(
            'SELECT DISTINCT ON (s.repo, s.pr_number) s.repo, s.pr_number, s.model_version, s.scored_at, '
            's.p_lands_clean, s.p_lands_after_rework, s.p_goes_nowhere, m."outcome_3class" AS outcome '
            'FROM score_results s LEFT JOIN mined_prs m ON m."tenant_id" = s.tenant_id AND m."repo" = s.repo '
            'AND m."pr_number" = s.pr_number '
            'WHERE s.scored_at >= %s AND s.rank_score IS NOT NULL AND s.p_lands_clean IS NOT NULL '
            'ORDER BY s.repo, s.pr_number, s.scored_at', (since,), tenant_id)

    def mined(self, tenant_id, since) -> pd.DataFrame:
        return self._query('SELECT * FROM mined_prs WHERE "tenant_id" = %s AND "created_at" >= %s',
                           (tenant_id, since), tenant_id)

    def new_outcomes(self, tenant_id, repo, since_epoch) -> int:
        since = datetime.fromtimestamp(since_epoch or 0, timezone.utc)
        got = self._query('SELECT count(*) FROM mined_prs WHERE "tenant_id" = %s AND "repo" = %s '
                          'AND "outcome_3class" IS NOT NULL AND "closed_at" > %s', (tenant_id, repo, since),
                          tenant_id)
        return int(got.iloc[0, 0])

    def write(self, tenant_id, day, rows: list[dict]):
        cols = ["tenant_id", "day", "repo", "model_name", "model_version", "status", "reasons", "window_days",
                "reference_days", "n_window", "n_reference", "prediction_psi", "max_feature_psi", "feature_psi",
                "outcome_window_days", "n_outcomes", "live_skill", "live_brier", "live_calibration_error",
                "validation_skill", "retrain_reason", "rollback_reason"]
        from psycopg.types.json import Jsonb

        sql = (f"INSERT INTO model_health ({', '.join(cols)}, computed_at) VALUES "
               f"({', '.join(['%s'] * len(cols))}, now()) ON CONFLICT (tenant_id, day, repo, model_version) DO UPDATE "
               f"SET {', '.join(f'{c} = EXCLUDED.{c}' for c in cols[5:])}, computed_at = now()")
        with self.connect() as conn:
            conn.execute("SELECT set_config('app.tenant_id', %s, true)", (str(tenant_id),))
            for r in rows:
                vals = {**r, "tenant_id": tenant_id, "day": day}
                vals["feature_psi"] = None if r.get("feature_psi") is None else Jsonb(r["feature_psi"])
                conn.execute(sql, [vals[c] for c in cols])


# ---------------------------------------------------------------- the run
def check_tenant(tenant_id, store: Store, registry: Registry, now: datetime, feature_names: list[str],
                 pooled: dict, do_apply: bool) -> list[dict]:
    org_rules, org_config = store.settings(tenant_id)
    lifecycle, drift = L.settings(org_rules, org_config)
    w = Window(now=now, drift=drift, lifecycle=lifecycle)
    scores = store.first_scores(tenant_id, w.horizon)
    if scores.empty:
        return []
    features = None
    if drift["enabled"] and feature_names:
        mined = store.mined(tenant_id, w.reference_start - timedelta(days=90))   # 90 days more: history features
        if not mined.empty:
            import outcome_features as OF

            features = OF.build_features(mined)
    repo_models = store.repo_models(tenant_id)
    rows = []
    for repo, part in scores.groupby("repo", sort=True):
        f = None if features is None else features[features["repo"] == repo]
        name, version, bundle = L.split_version(str(part.sort_values("scored_at")["model_version"].iloc[-1]))
        vskill = validation_skill(registry.version_tags(name, version), bundle) if version else None
        m = measure_repo(repo, part, f, w, feature_names, vskill)
        if m is None:
            continue
        row = m.row
        if name == GLOBAL_MODEL:                       # pooled over tenants; decided once, in run()
            acc = pooled.setdefault((name, version), [[], []])     # both bundles: one version, one verdict
            acc[0].append(m.live_P)
            acc[1].append(m.live_y)
        else:
            row["rollback_reason"] = L.rollback_reason(row["live_skill"], vskill, row["n_outcomes"],
                                                       lifecycle["auto_rollback"])
            if do_apply and version:
                registry.tag_version(name, version, live_tags(row, now))
        if repo_models:
            own = L.model_name(repo)
            last = registry.last_trained(own)
            since_days = None if last is None else (now.timestamp() - last) / DAY
            new = store.new_outcomes(tenant_id, repo, last)
            row["retrain_reason"] = L.retrain_reason(lifecycle["retrain"], row["status"], since_days, new)
            if do_apply:
                registry.tag_model(own, POLICY_TAG, json.dumps(
                    {"tenant_id": str(tenant_id), "promotion": lifecycle["promotion"],
                     "auto_rollback": lifecycle["auto_rollback"]}, sort_keys=True))
        rows.append(row)
    if do_apply and rows:
        store.write(tenant_id, now.date(), rows)
    return rows


def live_tags(row: dict, now: datetime) -> dict:
    fmt = lambda v: "" if v is None else f"{v:.6f}"  # noqa: E731
    return {"live_skill": fmt(row["live_skill"]), "live_calibration_error": fmt(row["live_calibration_error"]),
            "live_outcomes": str(row["n_outcomes"]), "live_window_days": str(row["outcome_window_days"]),
            "live_checked_at": now.strftime("%Y-%m-%dT%H:%M:%SZ")}


def run(store: Store, registry: Registry, do_apply: bool, now: datetime | None = None) -> dict:
    now = now or datetime.now(timezone.utc)
    feature_names = top_features()
    pooled, out = {}, {}
    for tenant_id in store.tenants():
        try:
            out[tenant_id] = check_tenant(tenant_id, store, registry, now, feature_names, pooled, do_apply)
        except Exception as err:  # noqa: BLE001  one tenant's failure is its own
            print(f"tenant {tenant_id}: failed: {type(err).__name__}: {err}", file=sys.stderr)
            out[tenant_id] = []
    window = L.LIFECYCLE_DEFAULTS["auto_rollback"]["window_days"]
    for (name, version), (Ps, ys) in pooled.items():
        P = np.vstack(Ps) if Ps else np.zeros((0, 3))
        y = np.concatenate(ys) if ys else np.zeros(0, int)
        s, b = L.skill(P, y)
        row = {"live_skill": s, "live_brier": b, "live_calibration_error": L.calibration_error(P, y),
               "n_outcomes": int(len(y)), "outcome_window_days": window}
        if do_apply and version:
            registry.tag_version(name, version, live_tags(row, now))
        out.setdefault("_global", []).append({"model_version": f"{name}/{version}", **row})
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--tracking-uri", default=os.environ.get("MLFLOW_TRACKING_URI"))
    ap.add_argument("--apply", action="store_true", help="write model_health and the MLflow tags")
    args = ap.parse_args(argv)
    if not args.tracking_uri:
        raise SystemExit("--tracking-uri or MLFLOW_TRACKING_URI is required")
    from mlflow.tracking import MlflowClient

    t0 = time.time()
    out = run(Store(), Registry(MlflowClient(tracking_uri=args.tracking_uri)), args.apply)
    for tenant_id, rows in out.items():
        for r in rows:
            print(json.dumps({"tenant": tenant_id, **{k: r.get(k) for k in (
                "repo", "model_version", "status", "prediction_psi", "n_outcomes", "live_skill",
                "live_calibration_error", "retrain_reason", "rollback_reason")}}, default=str))
    print(json.dumps({"applied": args.apply, "tenants": len([k for k in out if k != "_global"]),
                      "rows": sum(len(v) for k, v in out.items() if k != "_global"),
                      "seconds": round(time.time() - t0, 1)}))


if __name__ == "__main__":
    main()
