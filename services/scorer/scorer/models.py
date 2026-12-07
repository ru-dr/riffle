"""The models in service, from the MLflow registry, kept in memory.

Which model scores a repo (the same rule as services/trainer and riffle_scorer.registry):
  1. The repo's own model, `riffle-outcome-{owner}-{repo}@champion`, if it is registered: the global model
     continued on that repo's PRs by the trainer (paid plans). Its `seen_repos` bundle is the one fitted on the repo.
  2. Otherwise the global model, `riffle-outcome-setup-g@champion`, with its `new_repos` bundle, whose calibration was
     fitted on repos it had not seen (ADR 0001: global first).

The global model is checked every CHECK_SECONDS in the background, so it is loaded before the first PR. A repo model
is looked up when that repo's first PR arrives and again once CHECK_SECONDS have passed; at most MAX_REPO_MODELS are
kept, the least recently used dropped first. A new version is loaded beside the old one and swapped in one step, so a
request always sees one whole model (one pinned model_version). If MLflow cannot be reached or a version does not
load, the loaded one stays in service, and a repo with no loaded model of its own is scored by the global model
(fail open).

A PR mined without external enrichment (or whose LLM call failed) gets the git-only global model
(`riffle-outcome-setup-g-gitonly`, MODEL_NAME_GITONLY) when one is registered.

A version's files are found by their meta.json, whatever the layout: register_model.py and the trainer register a
folder holding seen_repos/ and new_repos/ (a repo model holds seen_repos/ only). They come through the MLflow server
(--serve-artifacts), so the scorer needs no access to the models bucket.
"""
from __future__ import annotations

import logging
import os
import re
import shutil
import tempfile
import threading
import time
from collections import OrderedDict, defaultdict
from dataclasses import dataclass

from . import predict

log = logging.getLogger("scorer.models")

GLOBAL, REPO, GITONLY = "global", "repo", "gitonly"
MISSING = ("RESOURCE_DOES_NOT_EXIST", "INVALID_PARAMETER_VALUE")     # MLflow: no such model, or no such alias


@dataclass(frozen=True)
class Loaded:
    model_version: str          # <model>/<version>/<bundle>, e.g. riffle-outcome-setup-g/7/new_repos
    version: str                # the registry version, e.g. 7
    variant: predict.Variant
    miner_version: str | None   # the model version's tag miner_version, when it was set
    source: str = GLOBAL        # global, repo (the repo's own model) or gitonly


def model_name(repo: str, template: str) -> str:
    """acme-corp/payments -> riffle-outcome-acme-corp-payments: the name the trainer registers a repo model under
    (services/trainer/riffle_trainer/publish.py), so anything MLflow dislikes becomes a hyphen in the same way."""
    owner, _, name = repo.partition("/")
    slug = lambda s: re.sub(r"[^A-Za-z0-9_.-]+", "-", s.strip()).strip("-").lower()  # noqa: E731
    return template.format(owner=slug(owner), repo=slug(name), slug=slug(repo.replace("/", "-")))


def discover(base: str) -> dict:
    """{bundle name: folder} for every folder under base holding a meta.json ("." for base itself)."""
    found = {}
    for root, dirs, files in os.walk(base):
        if "meta.json" in files:
            found.setdefault(os.path.basename(root) if root != base else ".", root)
            dirs[:] = []                                 # a bundle holds no bundles
    return found


def _missing(err: Exception) -> bool:
    return isinstance(err, LookupError) or getattr(err, "error_code", None) in MISSING


class ModelStore:
    def __init__(self, tracking_uri: str, name: str = "riffle-outcome-setup-g", alias: str = "champion",
                 variant: str = "new_repos", repo_template: str | None = "riffle-outcome-{owner}-{repo}",
                 repo_variant: str = "seen_repos", check_seconds: float = 60.0, max_repo_models: int = 8,
                 cache_dir: str | None = None, client=None, download=None, now=time.monotonic,
                 gitonly_name: str | None = "riffle-outcome-setup-g-gitonly"):
        self.name, self.alias, self.variant, self.gitonly_name = name, alias, variant, gitonly_name
        self.repo_template, self.repo_variant = repo_template, repo_variant
        self.check_seconds, self.max_repo_models, self.now = check_seconds, max_repo_models, now
        self.cache_dir = cache_dir or tempfile.gettempdir()
        self._client = client
        self._download = download
        self._tracking_uri = tracking_uri
        self._current: Loaded | None = None
        self._lock = threading.Lock()
        self._repos: OrderedDict[str, tuple[float, Loaded | None]] = OrderedDict()   # repo and git-only models
        self._repos_lock = threading.Lock()
        self._name_locks: dict[str, threading.Lock] = defaultdict(threading.Lock)
        self.attempted = threading.Event()     # set after the first global check, whatever its result

    @property
    def current(self) -> Loaded | None:
        """The global model: one read of one reference, so a request keeps the model it got."""
        return self._current

    def client(self):
        if self._client is None:
            from mlflow.tracking import MlflowClient
            self._client = MlflowClient(tracking_uri=self._tracking_uri)
        return self._client

    def download(self, uri: str, dst: str) -> str:
        if self._download is not None:
            return self._download(uri, dst)
        import mlflow.artifacts
        return mlflow.artifacts.download_artifacts(artifact_uri=uri, dst_path=dst,
                                                   tracking_uri=self._tracking_uri)

    def _load(self, name: str, mv, variant: str, source: str) -> Loaded:
        """Download one version's bundle and load it. Tries <source>/<variant> first (one bundle, not both); falls
        back to the whole version and picks by meta.json: variant, then new_repos, then seen_repos."""
        dst = tempfile.mkdtemp(prefix=f"model-{mv.version}-", dir=self.cache_dir)
        try:
            src = mv.source.rstrip("/")
            one, whole = os.path.join(dst, "one"), os.path.join(dst, "all")
            os.makedirs(one)
            os.makedirs(whole)                          # MLflow downloads only into a folder that exists
            try:
                found = discover(self.download(f"{src}/{variant}", one))
            except Exception:  # noqa: BLE001  no such folder in this version: fetch it all
                found = {}
            if not found:
                found = discover(self.download(src, whole))
            if not found:
                raise FileNotFoundError(f"{name} version {mv.version} has no meta.json")
            bundle = next((b for b in (variant, "new_repos", "seen_repos") if b in found), next(iter(found)))
            label = variant if bundle == "." else bundle
            return Loaded(model_version=f"{name}/{mv.version}/{label}", version=str(mv.version),
                          variant=predict.Variant(found[bundle]),
                          miner_version=(mv.tags or {}).get("miner_version"), source=source)
        finally:
            shutil.rmtree(dst, ignore_errors=True)      # the model is in memory; the files are not needed

    def refresh(self) -> bool:
        """Load the global model's alias version if it is not the one in service. True when a new one was swapped in."""
        with self._lock:
            try:
                mv = self.client().get_model_version_by_alias(self.name, self.alias)
                if self._current is not None and self._current.version == str(mv.version):
                    return False
                loaded = self._load(self.name, mv, self.variant, GLOBAL)
                old, self._current = self._current, loaded
                log.info("model in service", extra={"model_version": loaded.model_version,
                                                    "replaced": old.model_version if old else None})
                return True
            except Exception:  # noqa: BLE001  MLflow down, no champion yet, or a model that does not load
                log.exception("model check failed; keeping %s",
                              self._current.model_version if self._current else "no model")
                return False
            finally:
                self.attempted.set()

    def for_repo(self, repo: str, fallback: Loaded | None = None) -> Loaded | None:
        """The model that scores this repo: its own when it has one, else `fallback` (default: the global model)."""
        fallback = fallback or self._current
        if not self.repo_template or not repo:
            return fallback
        return self._named(model_name(repo, self.repo_template), self.repo_variant, REPO) or fallback

    def git_only(self) -> Loaded | None:
        """The global model trained without LLM, OSV and Semgrep inputs (None: not registered or not loadable)."""
        return self._named(self.gitonly_name, self.variant, GITONLY) if self.gitonly_name else None

    def _named(self, name: str, variant: str, source: str) -> Loaded | None:
        """The alias version of one more model, looked up at most every check_seconds; None when it has none."""
        with self._repos_lock:
            hit = self._repos.get(name)
            if hit and self.now() - hit[0] < self.check_seconds:
                self._repos.move_to_end(name)
                return hit[1]
            lock = self._name_locks[name]
        with lock:                                       # one lookup per model at a time; others go on
            with self._repos_lock:
                hit = self._repos.get(name)
                if hit and self.now() - hit[0] < self.check_seconds:
                    return hit[1]
            loaded = hit[1] if hit else None
            try:
                mv = self.client().get_model_version_by_alias(name, self.alias)
                if loaded is None or loaded.version != str(mv.version):
                    new = self._load(name, mv, variant, source)
                    log.info("model in service", extra={"model_version": new.model_version,
                                                        "replaced": loaded.model_version if loaded else None})
                    loaded = new
            except Exception as err:  # noqa: BLE001
                if _missing(err):
                    loaded = None                         # not registered (or no champion yet)
                else:                                     # MLflow down or a bad version: keep what is loaded
                    log.warning("model check failed for %s; keeping %s", name,
                                loaded.model_version if loaded else "none", exc_info=True)
            with self._repos_lock:
                self._repos[name] = (self.now(), loaded)
                self._repos.move_to_end(name)
                while len(self._repos) > self.max_repo_models:
                    self._repos.popitem(last=False)
            return loaded

    def repo_models(self) -> list[str]:
        with self._repos_lock:
            return [m.model_version for _, m in self._repos.values() if m is not None]


def from_env() -> ModelStore:
    e = os.environ
    return ModelStore(tracking_uri=e.get("MLFLOW_TRACKING_URI", "http://mlflow.riffle-ml.svc:5000"),
                      name=e.get("MODEL_NAME", "riffle-outcome-setup-g"),
                      alias=e.get("MODEL_ALIAS", "champion"),
                      variant=e.get("MODEL_VARIANT", "new_repos"),
                      repo_template=e.get("REPO_MODEL_TEMPLATE", "riffle-outcome-{owner}-{repo}") or None,
                      repo_variant=e.get("REPO_MODEL_VARIANT", "seen_repos"),
                      check_seconds=float(e.get("MODEL_CHECK_SECONDS", "60")),
                      max_repo_models=int(e.get("MAX_REPO_MODELS", "8")),
                      gitonly_name=e.get("MODEL_NAME_GITONLY", "riffle-outcome-setup-g-gitonly") or None)
