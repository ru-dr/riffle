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

The global model's drift is measured once a day over every active tenant (global_model_health, one row per day and
serving version): the first score of each PR the global model scored, read under each tenant's own app.tenant_id,
pooled (only the numbers, no repo or PR, leave a tenant's read), and its PSI computed as for a repo (lifecycle.psi,
10 quantile groups, missing as its own group) on the three predicted outcomes and on the top inputs. Its settings are
the platform's, never one tenant's org_config:

  RIFFLE_GLOBAL_DRIFT_THRESHOLD (0.2), RIFFLE_GLOBAL_DRIFT_WINDOW_DAYS (7), RIFFLE_GLOBAL_DRIFT_REFERENCE_DAYS (90),
  RIFFLE_GLOBAL_DRIFT_MIN_PRS (200), RIFFLE_GLOBAL_RETRAIN_ON_DRIFT (1), RIFFLE_GLOBAL_RETRAIN_MIN_DAYS (7).

retrain_due is set on drift when on-drift retraining is on and at least RETRAIN_MIN_DAYS days have passed since the
newest earlier row that had it (today excluded, so a rerun keeps today's answer): a cooldown, so noise cannot start
training every day. input_psi holds every top input (RIFFLE_DRIFT_FEATURES, the repos' list) that could be measured.
A failure anywhere in the global part is a warning; the tenants' rows are already written.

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

    # The global model's table holds no tenant data (aggregates only), so no app.tenant_id and no row-level security.
    def global_last_retrain(self, day):
        """The day of the newest global_model_health row before `day` (`day` itself excluded) that asked for a
        retrain, or None when none did."""
        got = self._query("SELECT max(day) FROM global_model_health WHERE retrain_due AND day < %s", (day,))
        v = got.iloc[0, 0] if len(got) else None
        return None if v is None or pd.isna(v) else pd.Timestamp(v).date()

    def write_global(self, day, row: dict):
        cols = ["day", "model_version", "status", "outcome_psi", "input_psi", "prs_window", "prs_reference",
                "tenants", "retrain_due", "retrain_reason", "reasons", "settings"]
        from psycopg.types.json import Jsonb

        sql = (f"INSERT INTO global_model_health ({', '.join(cols)}, checked_at) VALUES "
               f"({', '.join(['%s'] * len(cols))}, now()) ON CONFLICT (day, model_version) DO UPDATE "
               f"SET {', '.join(f'{c} = EXCLUDED.{c}' for c in cols[2:])}, checked_at = now()")
        vals = {**row, "day": day, "input_psi": None if row.get("input_psi") is None else Jsonb(row["input_psi"]),
                "reasons": Jsonb(list(row.get("reasons") or [])),
                "settings": Jsonb({k: row.get(k) for k in ("threshold", "window_days", "reference_days", "min_prs")})}
        with self.connect() as conn:
            conn.execute(sql, [vals[c] for c in cols])


# ---------------------------------------------------------------- the run
def check_tenant(tenant_id, store: Store, registry: Registry, now: datetime, feature_names: list[str],
                 pooled: dict, do_apply: bool, cache: dict | None = None) -> list[dict]:
    """One tenant's model_health rows. `cache`, when given, keeps what was read (with the date it was read from) so
    the global drift does not read it again."""
    org_rules, org_config = store.settings(tenant_id)
    lifecycle, drift = L.settings(org_rules, org_config)
    w = Window(now=now, drift=drift, lifecycle=lifecycle)
    scores = store.first_scores(tenant_id, w.horizon)
    if cache is not None:
        cache["scores"] = (w.horizon, scores)
    if scores.empty:
        return []
    features = None
    if drift["enabled"] and feature_names:
        since = w.reference_start - timedelta(days=90)                 # 90 days more: history features
        mined = store.mined(tenant_id, since)
        if not mined.empty:
            import outcome_features as OF

            features = OF.build_features(mined)
        if cache is not None:
            cache["features"] = (since, features)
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


def run(store: Store, registry: Registry, do_apply: bool, now: datetime | None = None, env=None) -> dict:
    now = now or datetime.now(timezone.utc)
    feature_names = top_features()
    pooled, out = {}, {}
    gpool = None
    try:
        gpool = GlobalPool(Window(now=now, drift=global_settings(env), lifecycle=L.settings()[0]), feature_names)
    except Exception as err:  # noqa: BLE001  the global part fails open
        _warn_global(err)
    for tenant_id in store.tenants():
        cache = {}
        try:
            out[tenant_id] = check_tenant(tenant_id, store, registry, now, feature_names, pooled, do_apply, cache)
        except Exception as err:  # noqa: BLE001  one tenant's failure is its own
            print(f"tenant {tenant_id}: failed: {type(err).__name__}: {err}", file=sys.stderr)
            out[tenant_id] = []
        if gpool is not None:
            try:
                gpool.collect(tenant_id, store, cache)
            except Exception as err:  # noqa: BLE001  left out of the pool; its own rows are written
                gpool.failed.append(str(tenant_id))
                _warn_global(err, f"tenant {tenant_id} left out")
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
    if gpool is not None:
        try:
            out["_global_drift"] = check_global(gpool, store, do_apply)
        except Exception as err:  # noqa: BLE001  the global part fails open
            _warn_global(err)
    return out


# ---------------------------------------------------------------- the global model's drift
GLOBAL_DRIFT_DEFAULTS = {"threshold": 0.2, "window_days": 7, "reference_days": 90, "min_prs": 200,
                         "on_drift": True, "retrain_min_days": 7}
GLOBAL_ENV = {"threshold": ("RIFFLE_GLOBAL_DRIFT_THRESHOLD", float),
              "window_days": ("RIFFLE_GLOBAL_DRIFT_WINDOW_DAYS", int),
              "reference_days": ("RIFFLE_GLOBAL_DRIFT_REFERENCE_DAYS", int),
              "min_prs": ("RIFFLE_GLOBAL_DRIFT_MIN_PRS", int),
              "retrain_min_days": ("RIFFLE_GLOBAL_RETRAIN_MIN_DAYS", int)}


def _warn_global(err, what="skipped"):
    print(f"global drift: {what}: {type(err).__name__}: {err}", file=sys.stderr)


def global_settings(env=None) -> dict:
    """The platform's drift settings for the global model, from the environment over GLOBAL_DRIFT_DEFAULTS. A value
    that does not parse, or is not above zero, keeps the default (with a warning). Shaped like a tenant's drift
    settings so lifecycle.health_status reads it the same way."""
    env = os.environ if env is None else env
    out = {"enabled": True, **GLOBAL_DRIFT_DEFAULTS}
    for key, (var, cast) in GLOBAL_ENV.items():
        raw = str(env.get(var, "")).strip()
        if not raw:
            continue
        try:
            v = cast(raw)
        except ValueError:
            v = None
        if v is None or not v > 0:
            print(f"global drift: {var}={raw!r} is not a number above 0; using {out[key]}", file=sys.stderr)
            continue
        out[key] = v
    raw = str(env.get("RIFFLE_GLOBAL_RETRAIN_ON_DRIFT", "")).strip().lower()
    if raw:
        out["on_drift"] = raw not in ("0", "false", "no", "off")
    return out


def global_retrain_due(status: str, settings: dict, recently_due) -> bool:
    """Drift, on-drift retraining on, and no retrain asked in the cooldown. `recently_due` None (could not be read)
    asks nothing: a retrain is never started on a guess."""
    return status == "drift" and bool(settings["on_drift"]) and recently_due is False


@dataclass
class GlobalPool:
    """What each tenant gives the global drift: the global model's first scores (version, time and the three
    probabilities; no repo, no PR) and the top inputs' values of those PRs, split into reference and window."""
    w: Window
    feature_names: list[str]
    scores: list = field(default_factory=list)
    inputs: dict = field(default_factory=dict)          # feature -> ([reference values], [window values])
    tenants: set = field(default_factory=set)
    failed: list = field(default_factory=list)

    def collect(self, tenant_id, store: Store, cache: dict):
        since = self.w.reference_start
        got = cache.get("scores")
        scores = got[1] if got is not None and got[0] <= since else store.first_scores(tenant_id, since)
        if scores.empty:
            return
        at = pd.to_datetime(scores["scored_at"], utc=True)
        model = scores["model_version"].astype(str).map(lambda v: L.split_version(v)[0])
        g = scores[((model == GLOBAL_MODEL) & (at >= since)).to_numpy()]
        if g.empty:
            return
        self.scores.append(g[["model_version", "scored_at", *PROB]].reset_index(drop=True))
        self.tenants.add(str(tenant_id))
        if not self.feature_names:
            return
        need = since - timedelta(days=90)                          # 90 days more: history features
        got = cache.get("features")
        if got is not None and got[0] <= need:
            features = got[1]
        else:
            mined = store.mined(tenant_id, need)
            features = None
            if not mined.empty:
                import outcome_features as OF

                features = OF.build_features(mined)
        if features is None or features.empty or "pr_number" not in features:
            return
        served = set(zip(g["repo"].astype(str), g["pr_number"].astype(int)))  # PRs the global model scored
        keep = np.array([(str(r), int(p)) in served for r, p in zip(features["repo"], features["pr_number"])], bool)
        f = features[keep]
        made = pd.to_datetime(f["created_at"], utc=True)
        f_ref, f_win = f[((made >= since) & (made < self.w.start)).to_numpy()], f[(made >= self.w.start).to_numpy()]
        for c in self.feature_names:
            if c in f.columns:
                ref, win = self.inputs.setdefault(c, ([], []))
                ref.extend(f_ref[c].tolist())
                win.extend(f_win[c].tolist())


def measure_global(pool: GlobalPool) -> dict | None:
    """The global model's drift from the pooled numbers: one row for the version serving now. None when no tenant
    had a score from the global model since the reference period began."""
    if not pool.scores:
        return None
    w, gs = pool.w, pool.w.drift
    s = pd.concat(pool.scores, ignore_index=True)
    s = s.assign(scored_at=pd.to_datetime(s["scored_at"], utc=True)).sort_values("scored_at", kind="stable")
    at = s["scored_at"]
    in_window = (at >= w.start).to_numpy()
    in_ref = ((at >= w.reference_start) & (at < w.start)).to_numpy()
    recent = s[in_window] if in_window.any() else s
    name, version, _ = L.split_version(str(recent["model_version"].iloc[-1]))
    # Both bundles of the serving version: one version, one verdict.
    serving = s["model_version"].astype(str).map(lambda v: L.split_version(v)[:2] == (name, version)).to_numpy()
    win = in_window & serving
    min_prs = int(gs["min_prs"])
    n_win, n_ref = int(win.sum()), int(in_ref.sum())

    outcome_psi = None
    if n_win >= min_prs and n_ref >= min_prs:
        vals = [L.psi(s.loc[in_ref, c].to_numpy(float), s.loc[win, c].to_numpy(float), min_n=min_prs) for c in PROB]
        vals = [v for v in vals if v is not None]
        outcome_psi = max(vals) if vals else None
    input_psi = {}
    for c, (ref, cur) in pool.inputs.items():
        v = L.psi(ref, cur, min_n=min_prs)
        if v is not None:
            input_psi[c] = round(v, 6)
    input_psi = dict(sorted(input_psi.items(), key=lambda kv: -kv[1]))     # every top input measured, largest first
    status, reasons = L.health_status(gs, outcome_psi, max(input_psi.values()) if input_psi else None,
                                      None, 0, 1, None)
    if n_win < min_prs or n_ref < min_prs:
        reasons.append(f"{n_win} PRs in the window and {n_ref} in the reference; {min_prs} needed on each side")
    if pool.failed:
        reasons.append(f"{len(pool.failed)} tenant(s) could not be read and are left out")
    return {"model_version": f"{name}/{version}", "status": status, "reasons": reasons,
            "outcome_psi": outcome_psi, "input_psi": input_psi or None, "prs_window": n_win,
            "prs_reference": n_ref, "tenants": len(pool.tenants), "retrain_due": False, "retrain_reason": None,
            "threshold": float(gs["threshold"]), "window_days": int(gs["window_days"]),
            "reference_days": int(gs["reference_days"]), "min_prs": min_prs}


def check_global(pool: GlobalPool, store: Store, do_apply: bool) -> list[dict]:
    """Measure, decide retrain_due with the cooldown, and write the day's global_model_health row (--apply)."""
    row = measure_global(pool)
    if row is None:
        return []
    day, gs = pool.w.now.date(), pool.w.drift
    if row["status"] == "drift" and gs["on_drift"]:
        try:
            last = store.global_last_retrain(day)              # the cooldown counts from the newest earlier ask
            recently = last is not None and (day - last).days < int(gs["retrain_min_days"])
        except Exception as err:  # noqa: BLE001  unknown cooldown: no retrain asked
            _warn_global(err, "cooldown unread, no retrain asked")
            recently = None
        row["retrain_due"] = global_retrain_due(row["status"], gs, recently)
        if recently:
            row["reasons"].append(f"a retrain was already asked in the last {gs['retrain_min_days']} days")
        elif recently is None:
            row["reasons"].append("could not read the last retrains; none asked")
    row["retrain_reason"] = "drift" if row["retrain_due"] else None
    if do_apply:
        store.write_global(day, row)
    return [row]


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
        if tenant_id.startswith("_"):
            continue
        for r in rows:
            print(json.dumps({"tenant": tenant_id, **{k: r.get(k) for k in (
                "repo", "model_version", "status", "prediction_psi", "n_outcomes", "live_skill",
                "live_calibration_error", "retrain_reason", "rollback_reason")}}, default=str))
    for r in out.get("_global", []):
        print(json.dumps({"global_live": r}, default=str))
    print(json.dumps({"global_drift": (out.get("_global_drift") or [None])[0]}, default=str))
    print(json.dumps({"applied": args.apply, "tenants": len([k for k in out if not k.startswith("_")]),
                      "rows": sum(len(v) for k, v in out.items() if not k.startswith("_")),
                      "seconds": round(time.time() - t0, 1)}))


if __name__ == "__main__":
    main()
