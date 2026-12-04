"""The PR's title and a size-capped diff, read as the GitHub App with the installation's token.

Only for installations that opted in to the AI summary. Before anything leaves for the LLM:
  - files matching org_config's default llm.excluded_paths (secrets, keys, .env) are dropped whole;
  - lines that look like secrets are redacted (fixed, not a setting: contracts/org_config.schema.json, llm);
  - the diff is cut at MAX_DIFF_CHARS, whole hunks first, and says so.
The App login is the pr-miner's (services/pr-miner/pr_miner/github_app.py): a JWT buys an installation token, kept
until five minutes before it expires.
"""
from __future__ import annotations

import fnmatch
import json
import re
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime

API = "https://api.github.com"
USER_AGENT = "riffle-explainer"
REFRESH_BEFORE_S = 300
MAX_DIFF_CHARS = 12_000
MAX_FILES = 100
EXCLUDED_PATHS = ("**/.env*", "**/*.pem", "**/*.key", "**/*secret*")      # org_config llm.excluded_paths default
SECRET = re.compile(
    r"(?i)(-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:ghp|gho|ghs|ghu|github_pat)_[A-Za-z0-9_]{20,}|\bsk-[A-Za-z0-9_-]{20,}"
    r"|\bAKIA[0-9A-Z]{16}\b|\bxox[abpr]-[A-Za-z0-9-]{10,}|(?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*\S+)")


class GitHubError(Exception):
    def __init__(self, msg: str, status: int = 0):
        super().__init__(msg)
        self.status = status


def _request(method: str, url: str, headers: dict, timeout: float = 15) -> tuple[int, object]:
    req = urllib.request.Request(url, method=method, headers={"User-Agent": USER_AGENT,
                                                               "Accept": "application/vnd.github+json",
                                                               "X-GitHub-Api-Version": "2022-11-28", **headers})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read()
            return resp.status, (json.loads(body) if body else None)
    except urllib.error.HTTPError as e:
        return e.code, None
    except (urllib.error.URLError, TimeoutError, OSError, ValueError) as e:
        raise GitHubError(f"{method} {url}: {e}") from e


def excluded(path: str, patterns=EXCLUDED_PATHS) -> bool:
    p = "/" + path.lstrip("/")
    return any(fnmatch.fnmatch(p, pat) or fnmatch.fnmatch(p, "/" + pat.removeprefix("**/")) for pat in patterns)


def redact(text: str) -> str:
    return SECRET.sub("[redacted]", text)


def diff_summary(files: list[dict], max_chars: int = MAX_DIFF_CHARS) -> str:
    """The files with their +/- counts, then their patches until max_chars."""
    head, body, used, cut = [], [], 0, False
    for f in files:
        name = str(f.get("filename", ""))
        if excluded(name):
            head.append(f"{name}: left out (excluded path)")
            continue
        head.append(f"{name} ({f.get('status')}, +{f.get('additions', 0)} -{f.get('deletions', 0)})")
        patch = redact(str(f.get("patch") or ""))
        if not patch or cut:
            continue
        chunk = f"--- {name}\n{patch}\n"
        if used + len(chunk) > max_chars:
            cut = True
            continue
        body.append(chunk)
        used += len(chunk)
    tail = ["(diff cut to its first files to stay under the size limit)"] if cut else []
    return "\n".join(head + [""] + body + tail).strip()


class GitHubApp:
    def __init__(self, app_id: str, private_key: str, api: str = API, request=_request, clock=time.time):
        if not app_id or not private_key:
            raise ValueError("GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY are required")
        self.app_id, self.private_key, self.api = str(app_id), private_key, api.rstrip("/")
        self._request, self._clock = request, clock
        self._tokens: dict[str, tuple[str, float]] = {}
        self._lock = threading.Lock()

    def app_jwt(self) -> str:
        import jwt
        now = int(self._clock())
        return jwt.encode({"iat": now - 60, "exp": now + 540, "iss": self.app_id}, self.private_key, algorithm="RS256")

    def installation_token(self, installation_id: str) -> str:
        with self._lock:
            hit = self._tokens.get(installation_id)
            if hit and hit[1] - self._clock() > REFRESH_BEFORE_S:
                return hit[0]
        status, data = self._request("POST", f"{self.api}/app/installations/{installation_id}/access_tokens",
                                     {"Authorization": f"Bearer {self.app_jwt()}"})
        if status != 201 or not isinstance(data, dict) or not data.get("token"):
            raise GitHubError(f"installation token for {installation_id}: HTTP {status}", status)
        expires = data.get("expires_at")
        exp = datetime.fromisoformat(expires.replace("Z", "+00:00")).timestamp() if expires else self._clock() + 3600
        with self._lock:
            self._tokens[installation_id] = (data["token"], exp)
        return data["token"]

    def _get(self, token: str, path: str):
        status, data = self._request("GET", f"{self.api}{path}", {"Authorization": f"Bearer {token}"})
        if status != 200:
            raise GitHubError(f"GET {path}: HTTP {status}", status)
        return data

    def pr_facts(self, installation_id: str, repo: str, number: int) -> dict:
        """{title, changed_files, additions, deletions, diff}: what the LLM may see of the PR."""
        token = self.installation_token(installation_id)
        pr = self._get(token, f"/repos/{repo}/pulls/{number}")
        files = self._get(token, f"/repos/{repo}/pulls/{number}/files?per_page={MAX_FILES}")
        if not isinstance(pr, dict) or not isinstance(files, list):
            raise GitHubError(f"/repos/{repo}/pulls/{number}: unexpected answer")
        return {"title": redact(str(pr.get("title") or ""))[:300], "changed_files": int(pr.get("changed_files") or 0),
                "additions": int(pr.get("additions") or 0), "deletions": int(pr.get("deletions") or 0),
                "diff": diff_summary(files)}
