"""Logging in as the GitHub App: a JWT signed with the App's private key buys an installation token per tenant.

Installation tokens last one hour. One is kept per installation and replaced five minutes before it expires, so a
long mine never runs on an expired token and each PR gets a token with time left (services/pr-miner/README.md).
"""
from __future__ import annotations

import json
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime

import jwt

API = "https://api.github.com"
USER_AGENT = "riffle-pr-miner"
REFRESH_BEFORE_S = 300


class GitHubError(Exception):
    """GitHub answered with an error or could not be reached. `status` is the HTTP status, 0 when unreachable."""

    def __init__(self, msg: str, status: int = 0):
        super().__init__(msg)
        self.status = status


def _request(method: str, url: str, headers: dict, timeout: float = 30) -> tuple[int, object, dict]:
    req = urllib.request.Request(url, method=method, headers={"User-Agent": USER_AGENT,
                                                               "Accept": "application/vnd.github+json",
                                                               "X-GitHub-Api-Version": "2022-11-28", **headers})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read()
            return resp.status, (json.loads(body) if body else None), dict(resp.headers)
    except urllib.error.HTTPError as e:
        body = e.read()
        try:
            data = json.loads(body) if body else None
        except ValueError:
            data = None
        return e.code, data, dict(e.headers or {})
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise GitHubError(f"{method} {url}: {e}") from e


class GitHubApp:
    def __init__(self, app_id: str, private_key: str, api: str = API, request=_request, clock=time.time):
        if not app_id or not private_key:
            raise ValueError("GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY are required")
        self.app_id, self.private_key, self.api = str(app_id), private_key, api.rstrip("/")
        self._request, self._clock = request, clock
        self._tokens: dict[str, tuple[str, float]] = {}
        self._lock = threading.Lock()

    def app_jwt(self) -> str:
        now = int(self._clock())
        # issued 60 s in the past against clock drift; GitHub allows at most 10 minutes
        return jwt.encode({"iat": now - 60, "exp": now + 540, "iss": self.app_id}, self.private_key,
                          algorithm="RS256")

    def installation_token(self, installation_id: str) -> str:
        with self._lock:
            hit = self._tokens.get(installation_id)
            if hit and hit[1] - self._clock() > REFRESH_BEFORE_S:
                return hit[0]
        status, data, _ = self._request(
            "POST", f"{self.api}/app/installations/{installation_id}/access_tokens",
            {"Authorization": f"Bearer {self.app_jwt()}"})
        if status != 201 or not isinstance(data, dict) or not data.get("token"):
            raise GitHubError(f"installation token for {installation_id}: HTTP {status}", status)
        expires = data.get("expires_at")
        exp = (datetime.fromisoformat(expires.replace("Z", "+00:00")).timestamp() if expires
               else self._clock() + 3600)
        with self._lock:
            self._tokens[installation_id] = (data["token"], exp)
        return data["token"]

    def get(self, token: str, path: str, params: dict | None = None) -> object:
        """GET a REST path with an installation token. Raises GitHubError on anything but 200 (404 included)."""
        url = f"{self.api}{path}"
        if params:
            url += "?" + "&".join(f"{k}={v}" for k, v in params.items())
        status, data, _ = self._request("GET", url, {"Authorization": f"Bearer {token}"})
        if status != 200:
            raise GitHubError(f"GET {path}: HTTP {status}", status)
        return data

    def open_prs(self, token: str, repo: str, limit: int) -> list[dict] | None:
        """The repo's open PRs, newest first, or None when there are more than `limit` (then concurrency stays
        null rather than counted over part of them)."""
        out: list[dict] = []
        page = 1
        while True:
            batch = self.get(token, f"/repos/{repo}/pulls", {"state": "open", "per_page": 100, "page": page})
            if not isinstance(batch, list):
                raise GitHubError(f"GET /repos/{repo}/pulls: not a list")
            out.extend(batch)
            if len(out) > limit:
                return None
            if len(batch) < 100:
                return out
            page += 1
