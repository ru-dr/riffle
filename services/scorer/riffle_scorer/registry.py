"""Which MLflow model scores a repo (its own @champion, else the global one), downloaded and cached on disk."""
from __future__ import annotations

import os
import re
import threading
import time
from dataclasses import dataclass

from . import bundle as bundle_mod

TENANT, GLOBAL = "tenant", "global"


def _env(name, default=None):
    v = os.environ.get(name)
    return v if v not in (None, "") else default


def model_name(repo: str, template: str) -> str:
    """facebook/react -> riffle-outcome-facebook-react. Anything MLflow dislikes becomes a hyphen."""
    owner, _, name = repo.partition("/")
    slug = lambda s: re.sub(r"[^A-Za-z0-9_.-]+", "-", s.strip()).strip("-").lower()  # noqa: E731
    return template.format(owner=slug(owner), repo=slug(name), slug=slug(repo.replace("/", "-")))


@dataclass
class Resolved:
    """A model folder on disk, ready to load."""
    name: str
    version: str
    alias: str
    source: str
    path: str
    cached: bool


class ModelNotAvailable(RuntimeError):
    """No model could be resolved: no tenant model, no global model, or the registry is unreachable."""


class Registry:
    """Resolves @champion to a version, downloads it once, and keeps the loaded bundles in memory."""

    def __init__(self, tracking_uri=None, template=None, global_model=None, alias=None, cache_dir=None,
                 champion_ttl=None, client=None):
        self.tracking_uri = tracking_uri or _env("MLFLOW_TRACKING_URI")
        self.template = template or _env("RIFFLE_MODEL_TEMPLATE", "riffle-outcome-{owner}-{repo}")
        self.global_model = global_model or _env("RIFFLE_GLOBAL_MODEL", "riffle-outcome-setup-g")
        self.alias = alias or _env("RIFFLE_MODEL_ALIAS", "champion")
        self.cache_dir = cache_dir or _env("RIFFLE_MODEL_CACHE", "/var/cache/riffle/models")
        self.champion_ttl = float(champion_ttl if champion_ttl is not None else _env("RIFFLE_CHAMPION_TTL", 300))
        self._client = client
        self._lock = threading.Lock()
        self._versions: dict[str, tuple[float, str | None]] = {}   # model name -> (looked up at, version)
        self._loaded: dict[tuple[str, str, str], bundle_mod.Bundle] = {}

    # ---------------------------------------------------------------- MLflow
    def client(self):
        if self._client is None:
            import mlflow
            from mlflow.tracking import MlflowClient

            if not self.tracking_uri:
                raise ModelNotAvailable("MLFLOW_TRACKING_URI is not set")
            mlflow.set_tracking_uri(self.tracking_uri)
            self._client = MlflowClient()
        return self._client

    def _champion_version(self, name: str) -> str | None:
        """The version @champion points at, or None if the model or the alias does not exist."""
        hit = self._versions.get(name)
        if hit and time.monotonic() - hit[0] < self.champion_ttl:
            return hit[1]
        try:
            version = str(self.client().get_model_version_by_alias(name, self.alias).version)
        except Exception:                                    # noqa: BLE001  no such model, or no such alias
            version = None
        self._versions[name] = (time.monotonic(), version)
        return version

    def download(self, name: str, version: str) -> tuple[str, bool]:
        """The version's files, from the cache if complete; the marker is written last so partial downloads retry."""
        target = os.path.join(self.cache_dir, re.sub(r"[^A-Za-z0-9_.-]+", "-", name), version)
        done = os.path.join(target, ".complete")
        if os.path.isfile(done):
            return target, True
        os.makedirs(target, exist_ok=True)
        self.fetch(f"models:/{name}/{version}", target)
        open(done, "w", encoding="utf-8").close()
        return target, False

    def fetch(self, uri: str, target: str) -> None:
        """Copy a model version's files into target (replaced in tests)."""
        import mlflow.artifacts

        self.client()                                        # sets the tracking URI
        mlflow.artifacts.download_artifacts(artifact_uri=uri, dst_path=target)

    # ---------------------------------------------------------------- choosing
    def resolve(self, repo: str) -> Resolved:
        """The tenant model for this repo if it has one, else the global model."""
        tenant = model_name(repo, self.template) if repo else None
        for name, source in ((tenant, TENANT), (self.global_model, GLOBAL)):
            if not name:
                continue
            version = self._champion_version(name)
            if version is None:
                continue
            path, cached = self.download(name, version)
            return Resolved(name=name, version=version, alias=self.alias, source=source, path=path, cached=cached)
        raise ModelNotAvailable(f"no @{self.alias} version of {tenant or '-'} or {self.global_model}")

    @staticmethod
    def discover(base: str) -> dict:
        """{bundle name: folder} for every meta.json under a downloaded version, at any depth."""
        found = {}
        for root, dirs, files in os.walk(base):
            if "meta.json" in files:
                found.setdefault(os.path.basename(root) if root != base else ".", root)
                dirs[:] = []                                 # a bundle holds no bundles
        return found

    def bundle_name(self, resolved: Resolved) -> str:
        """seen_repos for a tenant model, new_repos for the global one; RIFFLE_BUNDLE overrides."""
        found = self.discover(resolved.path)
        if not found:
            raise ModelNotAvailable(f"{resolved.name} version {resolved.version} has no meta.json")
        wanted = _env("RIFFLE_BUNDLE") or ("seen_repos" if resolved.source == TENANT else "new_repos")
        for name in (wanted, "new_repos", "seen_repos"):
            if name in found:
                return name
        return next(iter(found))

    def load(self, repo: str) -> tuple[bundle_mod.Bundle, Resolved, str]:
        """The bundle to score this repo with, loaded once per (model, version, bundle)."""
        resolved = self.resolve(repo)
        name = self.bundle_name(resolved)
        key = (resolved.name, resolved.version, name)
        with self._lock:
            if key not in self._loaded:
                self._loaded[key] = bundle_mod.load(self.discover(resolved.path)[name], name=resolved.name)
            return self._loaded[key], resolved, name

    def reload(self) -> None:
        """Forget the loaded bundles and the alias lookups; the downloaded files stay."""
        with self._lock:
            self._loaded.clear()
            self._versions.clear()

    def loaded(self) -> list[dict]:
        return [{"model": n, "version": v, "bundle": b, "features": len(x.features), "seeds": len(x.seeds)}
                for (n, v, b), x in self._loaded.items()]
