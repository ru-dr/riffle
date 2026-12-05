"""The repo copies and the miner's saved setup, on local disk (CACHE_DIR).

    <CACHE_DIR>/repos/<tenant>/<owner>__<name>     full clone, default branch kept at origin's tip
    <CACHE_DIR>/state/<tenant>/<owner>__<name>     the miner's state_dir: setup cache, CI history, maintainers.json,
                                                   history.partial.jsonl (earlier rows with sidecars, downloaded
                                                   from the backfill's object in the bucket, history.py)
    <CACHE_DIR>/published/<delivery_id>.json       messages already published (idempotency)

One lock per repo: one mine at a time per clone. The GitHub token reaches git only as an http.extraheader in the
clone's own config for the duration of one fetch and mine, never in the remote URL.
TODO: sync repos/ and state/ to the snapshots bucket so a new pod does not clone again (README).
"""
from __future__ import annotations

import base64
import json
import os
import re
import shutil
import subprocess
import threading
from contextlib import contextmanager

GITHUB = "https://github.com/"
_HEADER_KEY = "http.https://github.com/.extraheader"


class GitFailed(Exception):
    pass


def _safe(part: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]", "_", part)


def git(*args: str, cwd: str | None = None, timeout: float = 3600) -> str:
    try:
        p = subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True, timeout=timeout,
                           env={**os.environ, "GIT_TERMINAL_PROMPT": "0"})
    except subprocess.TimeoutExpired as e:
        raise GitFailed(f"git {args[0]}: timed out") from e
    if p.returncode != 0:
        # the token is never in argv for fetches; scrub anyway
        raise GitFailed(f"git {args[0]}: {re.sub(r'basic [A-Za-z0-9+/=]+', 'basic ***', p.stderr.strip())[-500:]}")
    return p.stdout


def auth_header(token: str) -> str:
    return "AUTHORIZATION: basic " + base64.b64encode(f"x-access-token:{token}".encode()).decode()


class Workspace:
    def __init__(self, root: str, remote_url=lambda repo: f"{GITHUB}{repo}.git"):
        self.root = root
        self.remote_url = remote_url
        self._locks: dict[str, threading.Lock] = {}
        self._guard = threading.Lock()
        os.makedirs(os.path.join(root, "published"), exist_ok=True)

    def _key(self, tenant: str, repo: str) -> str:
        owner, name = repo.split("/", 1)
        return os.path.join(_safe(tenant), f"{_safe(owner)}__{_safe(name)}")

    def clone_dir(self, tenant: str, repo: str) -> str:
        return os.path.join(self.root, "repos", self._key(tenant, repo))

    def state_dir(self, tenant: str, repo: str) -> str:
        d = os.path.join(self.root, "state", self._key(tenant, repo))
        os.makedirs(d, exist_ok=True)
        return d

    @contextmanager
    def lock(self, tenant: str, repo: str):
        key = self._key(tenant, repo)
        with self._guard:
            lk = self._locks.setdefault(key, threading.Lock())
        with lk:
            yield

    @contextmanager
    def authorized(self, path: str, token: str | None):
        """The token as the clone's extraheader while the block runs (gitio's own fetches of PR heads use it)."""
        if token and self.remote_url("o/r").startswith(GITHUB):
            git("config", "--local", _HEADER_KEY, auth_header(token), cwd=path)
        try:
            yield
        finally:
            if token and self.remote_url("o/r").startswith(GITHUB):
                try:
                    git("config", "--local", "--unset-all", _HEADER_KEY, cwd=path)
                except GitFailed:
                    pass

    def sync(self, tenant: str, repo: str, token: str | None) -> str:
        """Clone the repo the first time, else fetch what is new; the local default branch is moved to origin's
        tip (the miner reads the default branch by name). Call under lock(). Returns the clone's path."""
        path = self.clone_dir(tenant, repo)
        url = self.remote_url(repo)
        extra = ["-c", f"http.extraheader={auth_header(token)}"] if token and url.startswith(GITHUB) else []
        if not os.path.isdir(os.path.join(path, ".git")):
            os.makedirs(os.path.dirname(path), exist_ok=True)
            tmp = path + ".partial"
            shutil.rmtree(tmp, ignore_errors=True)                    # a half clone from a killed pod: start over
            git(*extra, "clone", "--quiet", "--no-tags", "--", url, tmp)
            os.replace(tmp, path)
        else:
            git(*extra, "fetch", "--quiet", "--prune", "--no-tags", "origin", cwd=path)
            git(*extra, "remote", "set-head", "origin", "--auto", cwd=path)
        head = git("symbolic-ref", "--short", "refs/remotes/origin/HEAD", cwd=path).strip()   # origin/main
        branch = head.split("/", 1)[1]
        git("checkout", "--quiet", "-B", branch, head, cwd=path)
        git("reset", "--quiet", "--hard", head, cwd=path)
        return path

    # ---- idempotency: what was published for a delivery ----
    def _done_path(self, delivery_id: str) -> str:
        return os.path.join(self.root, "published", _safe(delivery_id) + ".json")

    def published(self, delivery_id: str) -> dict | None:
        try:
            with open(self._done_path(delivery_id), encoding="utf-8") as fh:
                return json.load(fh)
        except (OSError, ValueError):
            return None

    def mark_published(self, delivery_id: str, message: dict) -> None:
        path = self._done_path(delivery_id)
        tmp = f"{path}.{os.getpid()}.{threading.get_ident()}.tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(message, fh)
        os.replace(tmp, path)
