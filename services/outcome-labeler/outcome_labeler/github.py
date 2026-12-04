"""Reading GitHub as the GitHub App: an installation token per tenant, and the miner's GitHubAPI with it.

The calls that make labels (the PR, its timeline, CI conclusions) are the miner's own (github_api.GitHubAPI), so they
read and classify exactly as in training. This module adds the App login and the three reads the miner does on its
clone instead (a PR's commits and files, one commit's message and files).
"""
from __future__ import annotations

import base64
import json
import threading
import time
import urllib.request

from . import miner

API = "https://api.github.com"


class GitHubError(RuntimeError):
    """GitHub could not be read: the message is retried, never labelled from a partial answer."""


def _b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


class AppTokens:
    """Installation tokens for the GitHub App (GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY), cached until 5 minutes
    before they expire (they last one hour)."""

    def __init__(self, app_id: str, private_key_pem: str, opener=None, now=time.time):
        from cryptography.hazmat.primitives import serialization
        self.app_id = str(app_id)
        self._key = serialization.load_pem_private_key(private_key_pem.encode(), password=None)
        self._open = opener or urllib.request.urlopen
        self.now = now
        self._cache: dict[str, tuple[float, str]] = {}
        self._lock = threading.Lock()

    def jwt(self) -> str:
        from cryptography.hazmat.primitives import hashes
        from cryptography.hazmat.primitives.asymmetric import padding
        t = int(self.now())
        head = _b64(json.dumps({"alg": "RS256", "typ": "JWT"}).encode())
        body = _b64(json.dumps({"iat": t - 60, "exp": t + 540, "iss": self.app_id}).encode())
        sig = self._key.sign(f"{head}.{body}".encode(), padding.PKCS1v15(), hashes.SHA256())
        return f"{head}.{body}.{_b64(sig)}"

    def token(self, installation_id: str) -> str:
        with self._lock:
            hit = self._cache.get(installation_id)
            if hit and hit[0] - self.now() > 300:
                return hit[1]
        req = urllib.request.Request(
            f"{API}/app/installations/{installation_id}/access_tokens", data=b"", method="POST",
            headers={"Authorization": f"Bearer {self.jwt()}", "Accept": "application/vnd.github+json",
                     "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "riffle-outcome-labeler"})
        try:
            with self._open(req, timeout=20) as r:
                data = json.loads(r.read())
        except Exception as e:  # noqa: BLE001  any failure: retry the message later
            raise GitHubError(f"installation token for {installation_id}: {e}") from e
        expires = data.get("expires_at", "")
        try:
            from datetime import datetime
            exp = datetime.fromisoformat(expires.replace("Z", "+00:00")).timestamp()
        except ValueError:
            exp = self.now() + 3000
        with self._lock:
            self._cache[installation_id] = (exp, data["token"])
        return data["token"]


class Repo:
    """One repository, read with one tenant's token, through the miner's GitHubAPI."""

    def __init__(self, repo: str, token: str | None):
        owner, name = repo.split("/", 1)
        self.st = miner.settings(token)
        self.api = miner.github_api.GitHubAPI(owner, name, self.st)
        self.path = f"/repos/{owner}/{name}"

    def _pages(self, path: str, limit: int) -> list:
        out: list = []
        for page in range(1, limit // 100 + 1):
            status, data, _ = self.api._get(path, {"per_page": 100, "page": page})
            if status != 200 or not isinstance(data, list):
                raise GitHubError(f"{path}: HTTP {status}")
            out.extend(data)
            if len(data) < 100:
                return out
        raise GitHubError(f"{path}: more than {limit} entries")

    def pr(self, number: int) -> dict:
        pr = self.api.fetch_pr(number)
        if pr is None:
            raise GitHubError(f"{self.path}/pulls/{number} unreadable")
        return pr

    def timeline(self, number: int) -> list[dict] | None:
        """None when unreadable or too long: the miner then leaves the timeline labels null."""
        return self.api.pr_timeline(number)

    def pr_commits(self, number: int) -> list[str]:
        # GitHub lists at most 250 commits here; the miner's range on a clone has no such cap.
        return [c["sha"] for c in self._pages(f"{self.path}/pulls/{number}/commits", 300)]

    def pr_files(self, number: int) -> list[str]:
        return [f["filename"] for f in self._pages(f"{self.path}/pulls/{number}/files", 3000)]

    def commit(self, sha: str) -> dict:
        """{"sha", "message", "committed_at", "files"} for one commit."""
        status, data, _ = self.api._get(f"{self.path}/commits/{sha}")
        if status != 200 or not isinstance(data, dict):
            raise GitHubError(f"{self.path}/commits/{sha}: HTTP {status}")
        c = data.get("commit") or {}
        when = (c.get("committer") or {}).get("date") or (c.get("author") or {}).get("date")
        return {"sha": sha, "message": c.get("message") or "", "committed_at": when,
                "files": [f["filename"] for f in data.get("files") or []]}

    def ci(self, sha: str, push_only: bool) -> tuple[str | None, str | None]:
        """(required, optional) conclusion, by the miner's check_conclusion. A merge commit's CI is its push runs."""
        c = self.api.check_conclusion(sha, events=("push",) if push_only else None)
        return c.get("required"), c.get("optional")
