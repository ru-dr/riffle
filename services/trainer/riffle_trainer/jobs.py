"""
jobs.py - a training run, start to finish, in the background.

Training takes minutes, not milliseconds, so POST /train answers with a job id and the work goes on in a worker
thread; GET /jobs/<id> is how a caller follows it. One job runs at a time per container: two runs would compete
for the same cores and make both slower than running them in turn.

A run: read the latest N PRs from Postgres (with the older ones their history is counted from), build the
features with the code training and serving share, fit the bundle, save it, score the held-out rows with the
saved files, log the run to MLflow and register a new version.

The version is registered without an alias. Whether it is good enough to serve is the registry's decision
(model_gates.py and the promotion rule), not the trainer's: a trainer that promoted its own work would have
nothing to fail against.
"""
from __future__ import annotations

import logging
import os
import threading
import time
import traceback
import uuid
from datetime import datetime, timezone

import numpy as np

import outcome_features as OF

from . import publish, tenant, train as T
from .db import Database

log = logging.getLogger("riffle.trainer.jobs")
GLOBAL, REPO = "global", "repo"
#: A global run fits both bundles from nothing; a repo run continues the champion into one bundle, which the
#: scorer picks for a tenant model (riffle_scorer.registry.bundle_name).
BUNDLES = {GLOBAL: ("seen_repos", "new_repos"), REPO: ("seen_repos",)}
MIN_TRAIN_PRS = int(os.environ.get("RIFFLE_MIN_TRAIN_PRS", 2000))


def _now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class Job:
    """One training run and what is known about it so far."""

    def __init__(self, scope, rows, repo=None, seeds=3, model=None, tenant_id=None, calibration="none"):
        self.id = uuid.uuid4().hex[:12]
        self.scope, self.rows, self.repo, self.seeds = scope, rows, repo, seeds
        self.tenant_id = tenant_id
        self.calibration = calibration or "none"      # org_rules model.lifecycle.calibration.method (ADR 0037)
        self.model_name = model
        self.state, self.step = "queued", "waiting for the worker"
        self.started, self.finished = _now(), None
        self.error, self.result, self.log = None, None, []

    def note(self, step):
        self.step = step
        self.log.append({"at": _now(), "step": step})

    def as_dict(self):
        return {"id": self.id, "state": self.state, "step": self.step, "scope": self.scope, "repo": self.repo,
                "tenant_id": self.tenant_id, "rows_requested": self.rows, "seeds": self.seeds,
                "calibration": self.calibration, "started": self.started,
                "finished": self.finished, "error": self.error, "result": self.result, "log": self.log[-20:]}


class Trainer:
    """Runs jobs one at a time and remembers the last ones."""

    def __init__(self, database: Database | None = None, registry: publish.Registry | None = None, keep=50,
                 allow_global: bool | None = None):
        self.db = database or Database()
        self.registry = registry or publish.Registry()
        # The global model is trained by the weekly training CronJob (infra/k8s/platform/training), whose versions
        # carry the bias gates promote.py waits for; a global run here could register but never serve. The trainer
        # therefore trains repo models unless RIFFLE_ALLOW_GLOBAL=1 (a test or a one-off experiment).
        if allow_global is None:
            allow_global = os.environ.get("RIFFLE_ALLOW_GLOBAL", "") in ("1", "true", "yes")
        self.allow_global = allow_global
        self.jobs: dict[str, Job] = {}
        self.order: list[str] = []
        self.keep = keep
        self._lock = threading.Lock()
        self._busy = threading.Lock()

    # ---------------------------------------------------------------- queue
    def submit(self, scope, rows, repo=None, seeds=3, model=None, tenant_id=None, calibration="none",
               wait=False) -> Job:
        if calibration not in T.CALIBRATION_METHODS:
            raise ValueError(f"calibration must be one of {', '.join(T.CALIBRATION_METHODS)}")
        if scope not in (GLOBAL, REPO):
            raise ValueError(f"scope must be {GLOBAL} or {REPO}")
        if scope == REPO and not repo:
            raise ValueError("a repo model needs repo")
        if scope == REPO and not tenant_id:
            # Row-level security (ADR 0029): without the tenant, a repo run sees only the public corpus and trains
            # on the wrong rows.
            raise ValueError("a repo model needs tenant_id")
        if scope == GLOBAL and not self.allow_global:
            raise ValueError("global models are trained by the weekly training CronJob, not the trainer "
                             "(set RIFFLE_ALLOW_GLOBAL=1 for an experiment)")
        if scope == GLOBAL and tenant_id:
            raise ValueError("a global model reads the public corpus only; tenant_id is for repo models")
        if scope == REPO and not self._repo_model_allowed(tenant_id):
            raise ValueError(f"tenant {tenant_id} is not on a plan with repo models (pro); the scorer uses the "
                             "global model for it")
        job = Job(scope, int(rows), repo=repo, seeds=int(seeds), model=model, tenant_id=tenant_id,
                  calibration=calibration)
        with self._lock:
            self.jobs[job.id] = job
            self.order.append(job.id)
            for old in self.order[:-self.keep]:
                self.jobs.pop(old, None)
            self.order = self.order[-self.keep:]
        if wait:                                           # the retrain job (retrain.py): one run after another
            self._run(job)
        else:
            threading.Thread(target=self._run, args=(job,), daemon=True, name=f"train-{job.id}").start()
        return job

    def _repo_model_allowed(self, tenant_id) -> bool:
        """Only pro tenants get repo models (plan_entitlements). If the plan cannot be read, the tenant is treated as
        free: no model is trained, which costs nothing, as the scorer would not use it for a free tenant anyway."""
        try:
            return self.db.repo_model_allowed(tenant_id)
        except Exception:  # noqa: BLE001
            log.warning("plan not read for tenant %s; treated as free", tenant_id, exc_info=True)
            return False

    def get(self, job_id) -> Job | None:
        return self.jobs.get(job_id)

    def recent(self, n=20) -> list:
        return [self.jobs[i].as_dict() for i in reversed(self.order[-n:]) if i in self.jobs]

    def busy(self) -> bool:
        return self._busy.locked()

    # ---------------------------------------------------------------- the run
    def _run(self, job: Job):
        with self._busy:                                   # one at a time: they would only slow each other down
            t0 = time.time()
            job.state = "running"
            try:
                job.result = self.train(job)
                job.state = "done"
            except Exception as err:                       # noqa: BLE001  a job's failure is its own
                job.state, job.error = "failed", f"{type(err).__name__}: {err}"
                job.log.append({"at": _now(), "step": "failed", "traceback": traceback.format_exc()[-2000:]})
            job.finished = _now()
            job.seconds = round(time.time() - t0, 1)

    def train(self, job: Job) -> dict:
        job.note(f"reading the latest {job.rows:,} PRs from the database")
        fetched = self.db.latest(job.rows, repo=job.repo, tenant_id=job.tenant_id,
                                 on_batch=lambda n, b: job.note(f"read {n:,} rows in {b} batches"))
        if fetched.train_prs == 0:
            raise RuntimeError("the database returned no rows for this scope")

        job.note(f"building features for {len(fetched.rows):,} PRs "
                 f"({fetched.context_prs:,} of them history only)")
        d = OF.build_features(fetched.rows)
        rows = OF.training_rows(d)
        window = d["_train_window"].fillna(False).to_numpy(bool) if "_train_window" in d else np.ones(len(d), bool)
        trainable = rows.train & window                     # context rows build history; they are not trained on
        if trainable.sum() < MIN_TRAIN_PRS:
            raise RuntimeError(f"only {int(trainable.sum())} of the rows can be trained on "
                               f"(mature, outside, exact diff); {MIN_TRAIN_PRS} is the minimum")

        y, repo_of = d["y"].to_numpy(), d["repo"].to_numpy()
        out, counts = {}, {"fetched": len(d), "train_window": fetched.train_prs,
                           "history_only": fetched.context_prs, "trainable": int(trainable.sum()),
                           "repos": fetched.repos}
        if fetched.renamed:
            job.note(f"the table folded {len(fetched.renamed)} column names to lower case "
                     f"({', '.join(fetched.renamed[:4])} ...); put back, but see infra/db/migrations/20261129000001_mined_prs.sql")
        folder = os.path.join(self.registry.work_dir, job.id)
        if job.scope == REPO:
            return self._tenant(job, d, y, repo_of, trainable, rows.weight, folder, counts, fetched)
        for bundle_name in BUNDLES[job.scope]:
            job.note(f"fitting {bundle_name} on {int(trainable.sum()):,} PRs, {job.seeds} seeds")
            va = self._validation(d, trainable, bundle_name)
            tr = trainable & ~va
            encoder = T.fit_encoder(d, tr)
            X = encoder.transform(d)
            bundle = T.fit_bundle(d, X, y, tr, va, rows.weight, repo_of, range(job.seeds),
                                  reason_lam=0.5 if bundle_name == "new_repos" else 1.0,
                                  on_step=lambda m, b=bundle_name: job.note(f"{b}: {m}"))
            path = T.save_bundle(bundle, encoder, os.path.join(folder, bundle_name), {
                "name": bundle_name, "trained_on": f"{self.db.table} @ {self.registry.tracking_uri or 'local'}",
                "train_prs": int(tr.sum()), "validation_prs": int(va.sum()),
                "validation": "PR hash" if bundle_name == "seen_repos" else "held-out repos",
                "built": _now(), "scope": job.scope, "repo": job.repo, "rows_requested": job.rows,
                "newest_pr": fetched.newest, "oldest_trained_pr": fetched.oldest_trained})
            job.note(f"{bundle_name}: saved, scoring the held-out rows with the saved files")
            out[bundle_name] = T.validation_scores(path, X, y, va, job.calibration)

        job.note("logging the run and registering a version")
        registered = self.registry.register(
            folder=folder, scope=job.scope, repo=job.repo, model_name=job.model_name, job=job,
            params={"scope": job.scope, "repo": job.repo or "-", "rows_requested": job.rows, "seeds": job.seeds,
                    "table": self.db.table, "history_days": self.db.history_days, "calibration": job.calibration,
                    "newest_pr": fetched.newest, "oldest_trained_pr": fetched.oldest_trained, **counts},
            metrics={f"{b}_{k}": v for b, s in out.items() for k, v in s.items()})
        return {"counts": counts, "bundles": out, "registered": registered,
                "retries": fetched.retries, "batches": fetched.batches}

    def _tenant(self, job, d, y, repo_of, trainable, weight, folder, counts, fetched) -> dict:
        """A repo's own model: the global champion continued on this repo's PRs (tenant.py)."""
        from riffle_scorer.registry import Registry as ScorerRegistry

        job.note(f"fetching the champion of {self.registry.global_model}")
        champion, resolved, base_bundle = ScorerRegistry(
            tracking_uri=self.registry.tracking_uri, global_model=self.registry.global_model,
            template="\x00none\x00").load(job.repo)          # a name no model has: always the global champion
        job.note(f"starting from {resolved.name} version {resolved.version} ({base_bundle})")
        X = champion.encoder.transform(d)                      # the champion's features and levels, unchanged
        va = self._validation(d, trainable, "seen_repos")
        tr = trainable & ~va
        bundle = tenant.refine(champion, X, y, d, tr, va, weight, repo_of,
                               on_step=lambda m: job.note(f"tenant: {m}"))
        path = T.save_bundle(bundle, champion.encoder, os.path.join(folder, "seen_repos"), {
            "name": "seen_repos", "scope": REPO, "repo": job.repo,
            "base_model": resolved.name, "base_version": resolved.version, "base_bundle": base_bundle,
            "carried_over": bundle["carried_over"], "extra_rounds": tenant.EXTRA_ROUNDS,
            "learning_rate": tenant.LEARNING_RATE, "trained_on": self.db.table,
            "train_prs": int(tr.sum()), "validation_prs": int(va.sum()), "validation": "PR hash",
            "built": _now(), "rows_requested": job.rows, "newest_pr": fetched.newest,
            "oldest_trained_pr": fetched.oldest_trained})
        job.note("saved, scoring the held-out rows with the saved files")
        scores = {"seen_repos": T.validation_scores(path, X, y, va, job.calibration),
                  "champion_on_the_same_rows": T.validation_scores(champion.path, X, y, va)}
        registered = self.registry.register(
            folder=folder, scope=REPO, repo=job.repo, model_name=job.model_name, job=job,
            params={"scope": REPO, "repo": job.repo, "rows_requested": job.rows, "seeds": len(champion.seeds),
                    "table": self.db.table, "base_model": resolved.name, "base_version": resolved.version,
                    "extra_rounds": tenant.EXTRA_ROUNDS, "learning_rate": tenant.LEARNING_RATE,
                    "calibration": job.calibration,
                    "carried_over": "; ".join(bundle["carried_over"]) or "nothing", **counts},
            metrics={f"{b}_{k}": v for b, s in scores.items() for k, v in s.items()})
        return {"counts": counts, "bundles": scores, "registered": registered,
                "base": {"model": resolved.name, "version": resolved.version, "bundle": base_bundle},
                "carried_over": bundle["carried_over"], "retries": fetched.retries, "batches": fetched.batches}

    @staticmethod
    def _validation(d, trainable, bundle_name) -> np.ndarray:
        """The held-out rows: 15% of PRs by a hash of the head commit, or 15% of whole repos for a model that
        will meet repos it has not seen, which is how the notebook fits each bundle's calibration."""
        key = [s if isinstance(s, str) and s else f"{r}#{n}"
               for s, r, n in zip(d.get("head_sha", d["repo"]), d["repo"], d["pr_number"])]
        if bundle_name == "seen_repos":
            return trainable & (np.array([split_hash(k, "val") for k in key]) < 0.15)
        repos = sorted(set(d["repo"].to_numpy()[trainable]), key=lambda r: split_hash(r, "final_val"))
        return trainable & np.isin(d["repo"].to_numpy(), repos[:max(1, round(0.15 * len(repos)))])


def split_hash(s: str, salt: str) -> float:
    """The notebook's split hash: stable across runs and machines, unlike hash()."""
    import hashlib

    return int(hashlib.sha1(f"{salt}:{s}".encode()).hexdigest()[:12], 16) / 16 ** 12
