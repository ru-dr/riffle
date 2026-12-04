"""GitHub as the App: a JWT signed with the App's private key, swapped for one installation token per tenant.

Tokens are cached until five minutes before they expire. They are never logged and never put in an exception's
message: errors carry the status code and GitHub's own short message only.

Rate limits (a 429, or a 403 that says it is one): the installation is blocked until GitHub's reset time, so the
other messages of that tenant wait without calling GitHub. A short wait is slept here; a long one raises
RateLimited and the caller has the message redelivered later.
"""
from __future__ import annotations

import base64
import json
import logging
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Callable

from prometheus_client import Counter

log = logging.getLogger("app_github.github")

REQUESTS = Counter("riffle_app_github_github_requests_total", "Calls to the GitHub API", ["endpoint", "status"])
RATE_LIMITED = Counter("riffle_app_github_rate_limited_total", "GitHub answers that were a rate limit")

USER_AGENT = "riffle-app-github"
API_VERSION = "2022-11-28"


@dataclass
class Response:
    status: int
    headers: dict[str, str]     # lower-case names
    body: bytes

    def json(self):
        return json.loads(self.body) if self.body else None


# (method, url, headers, body) -> Response. The real one is urllib; tests pass a fake GitHub.
Transport = Callable[[str, str, dict, bytes | None], Response]


def urllib_transport(timeout: float = 15.0) -> Transport:
    def send(method: str, url: str, headers: dict, body: bytes | None) -> Response:
        req = urllib.request.Request(url, data=body, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return Response(r.status, {k.lower(): v for k, v in r.headers.items()}, r.read())
        except urllib.error.HTTPError as e:
            return Response(e.code, {k.lower(): v for k, v in (e.headers or {}).items()}, e.read() or b"")
    return send


class GitHubError(Exception):
    """GitHub said no. `retry` is True when the same call may work later (5xx, network)."""

    def __init__(self, status: int, message: str, retry: bool):
        super().__init__(f"GitHub {status}: {message}")
        self.status, self.retry = status, retry


class RateLimited(Exception):
    def __init__(self, wait_seconds: float):
        super().__init__(f"GitHub rate limit; retry in {wait_seconds:.0f}s")
        self.wait_seconds = wait_seconds


def _b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def app_jwt(app_id: str, private_key_pem: str, now: float | None = None) -> str:
    """RS256 JWT for the App: issued a minute in the past (clock drift), valid nine minutes (GitHub allows ten)."""
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import padding

    now = int(time.time() if now is None else now)
    header = _b64(json.dumps({"alg": "RS256", "typ": "JWT"}, separators=(",", ":")).encode())
    payload = _b64(json.dumps({"iat": now - 60, "exp": now + 540, "iss": str(app_id)},
                              separators=(",", ":")).encode())
    key = serialization.load_pem_private_key(private_key_pem.encode(), password=None)
    signing_input = f"{header}.{payload}".encode()
    return f"{header}.{payload}.{_b64(key.sign(signing_input, padding.PKCS1v15(), hashes.SHA256()))}"


def _short_message(r: Response) -> str:
    try:
        return str((r.json() or {}).get("message", ""))[:200]
    except (ValueError, AttributeError):
        return ""


def rate_limit_wait(r: Response, now: float) -> float | None:
    """Seconds to wait when the answer is a rate limit, else None. A 403 without a limit header is a permission
    problem, not a limit."""
    if r.status not in (403, 429):
        return None
    if "retry-after" in r.headers:
        try:
            return max(1.0, float(r.headers["retry-after"]))
        except ValueError:
            return 60.0
    if r.headers.get("x-ratelimit-remaining") == "0":
        try:
            return max(1.0, float(r.headers.get("x-ratelimit-reset", "0")) - now)
        except ValueError:
            return 60.0
    if r.status == 429 or "rate limit" in _short_message(r).lower():   # secondary limit without headers
        return 60.0
    return None


class GitHubApp:
    MAX_TRIES = 4

    def __init__(self, app_id: str, private_key_pem: str, transport: Transport | None = None,
                 api_url: str = "https://api.github.com", clock: Callable[[], float] = time.time,
                 sleep: Callable[[float], None] = time.sleep, max_inline_wait: float = 10.0,
                 refresh_before: float = 300.0):
        if not app_id or not private_key_pem:
            raise ValueError("GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY are required")
        self.app_id, self._key = str(app_id), private_key_pem
        self.transport = transport or urllib_transport()
        self.api = api_url.rstrip("/")
        self.clock, self.sleep = clock, sleep
        self.max_inline_wait, self.refresh_before = max_inline_wait, refresh_before
        self._lock = threading.Lock()
        self._tokens: dict[str, tuple[str, float]] = {}     # installation id -> (token, expires at)
        self._blocked: dict[str, float] = {}                # installation id -> rate limited until

    # ---- tokens ----

    def _installation_token(self, installation_id: str) -> str:
        now = self.clock()
        with self._lock:
            cached = self._tokens.get(installation_id)
            if cached and cached[1] - self.refresh_before > now:
                return cached[0]
        r = self._send("POST", f"/app/installations/{installation_id}/access_tokens", installation_id,
                       auth=f"Bearer {app_jwt(self.app_id, self._key, now)}", endpoint="access_tokens")
        body = r.json() or {}
        token, expires = body["token"], _parse_time(body.get("expires_at"), default=now + 3600)
        with self._lock:
            self._tokens[installation_id] = (token, expires)
        return token

    def forget_token(self, installation_id: str):
        with self._lock:
            self._tokens.pop(installation_id, None)

    # ---- calls ----

    def request(self, method: str, path: str, installation_id: str, body: dict | None = None,
                endpoint: str = "other"):
        """One API call as the installation. Returns the parsed JSON. A 401 drops the cached token and tries once
        more with a new one (it may have been revoked early)."""
        for attempt in (1, 2):
            token = self._installation_token(installation_id)
            try:
                return self._send(method, path, installation_id, auth=f"token {token}", body=body,
                                  endpoint=endpoint).json()
            except GitHubError as e:
                if e.status == 401 and attempt == 1:
                    self.forget_token(installation_id)
                    continue
                raise

    def _send(self, method: str, path: str, installation_id: str, auth: str, body: dict | None = None,
              endpoint: str = "other") -> Response:
        headers = {"Accept": "application/vnd.github+json", "X-GitHub-Api-Version": API_VERSION,
                   "User-Agent": USER_AGENT, "Authorization": auth}
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        wait = 0.0
        for _ in range(self.MAX_TRIES):
            self._wait_if_blocked(installation_id)
            try:
                r = self.transport(method, self.api + path, headers, data)
            except OSError as e:     # network: DNS, reset, timeout
                REQUESTS.labels(endpoint, "network").inc()
                raise GitHubError(0, type(e).__name__, retry=True) from None
            REQUESTS.labels(endpoint, str(r.status)).inc()
            wait = rate_limit_wait(r, self.clock())
            if wait is not None:
                RATE_LIMITED.inc()
                with self._lock:
                    self._blocked[installation_id] = max(self._blocked.get(installation_id, 0), self.clock() + wait)
                log.warning("rate limited by GitHub", extra={"tenant_id": installation_id, "status": r.status,
                                                             "wait_seconds": round(wait, 1), "endpoint": endpoint})
                continue        # _wait_if_blocked sleeps a short wait or raises RateLimited for a long one
            if r.status >= 400:
                raise GitHubError(r.status, _short_message(r), retry=r.status >= 500)
            return r
        raise RateLimited(wait)     # limited again after every short wait: let Pub/Sub's backoff take over

    def _wait_if_blocked(self, installation_id: str):
        with self._lock:
            until = self._blocked.get(installation_id, 0)
        wait = until - self.clock()
        if wait <= 0:
            return
        if wait > self.max_inline_wait:
            raise RateLimited(wait)
        self.sleep(wait)


def _parse_time(s: str | None, default: float) -> float:
    if not s:
        return default
    from datetime import datetime
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return default
