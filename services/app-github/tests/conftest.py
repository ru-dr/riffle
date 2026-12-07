import copy
import json
import re
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
sys.path.insert(0, str(HERE.parent))           # app_github

from app_github.github import GitHubApp, Response  # noqa: E402

APP_ID = "123456"

RESULT = {
    "delivery_id": "72d3162e-cc78-11e3-81ab-4c9367dc0958", "tenant_id": "48213", "repo": "acme-corp/payments",
    "pr_number": 42, "head_sha": "a3f1c9e2" + "0" * 32, "trigger": "opened",
    "p_lands_clean": 0.4123, "p_lands_after_rework": 0.35, "p_goes_nowhere": 0.2377, "p_merge": 0.7623,
    "p_reason_abandoned": 0.5, "p_reason_duplicate": 0.1, "p_reason_unwanted": 0.2, "p_reason_ci_technical": 0.1,
    "p_reason_unknown": 0.1, "p_label_bad": 0.05, "p_label_revert": 0.01, "p_label_hotfix": 0.02,
    "p_label_szz_bug": 0.03, "rank_score": 0.6223, "rank_mode": "merge_first", "rank_band": "review_first",
    "model_version": "riffle-outcome-setup-g/7/new_repos", "miner_version": "7.2.2", "layer_weight": 0.0,
    "unranked_reason": None, "scored_at": "2026-11-27T12:00:00.250Z",
    "explanation": "Small change by a returning contributor.",
}


def result(**kw):
    r = copy.deepcopy(RESULT)
    r.update(kw)
    return r


def unranked(reason, **kw):
    keys = [k for k in RESULT if k.startswith("p_")]
    return result(**{k: None for k in keys}, rank_score=None, rank_band=None, model_version=None,
                  unranked_reason=reason, **kw)


@pytest.fixture(scope="session")
def private_key():
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                            serialization.NoEncryption()).decode()
    return key, pem


class FakeGitHub:
    """Enough of the GitHub API for check runs: installation tokens, list, create and update. `fail` queues answers
    (status, headers, body) that are returned before the real handling, one per call."""

    def __init__(self, clock):
        self.clock = clock
        self.calls = []                     # (method, path, headers, body)
        self.runs = {}                      # id -> run
        self.next_id = 1000
        self.tokens_issued = 0
        self.fail = []
        self.revoked = set()
        self.token_seconds = 3600
        self.installations = {"48213"}
        self.comments = {}                  # (repo, pr) -> [comment]
        self.forbid_comments = False

    def __call__(self, method, url, headers, body):
        path = url.removeprefix("https://api.github.com")
        data = json.loads(body) if body else None
        self.calls.append((method, path, headers, data))
        if self.fail:
            status, h, b = self.fail.pop(0)
            return Response(status, h, json.dumps(b).encode())
        if m := re.fullmatch(r"/app/installations/(\d+)/access_tokens", path):
            assert headers["Authorization"].startswith("Bearer ")
            if m.group(1) not in self.installations:
                return self._json(404, {"message": "Not Found"})
            self.tokens_issued += 1
            from datetime import datetime, timezone
            exp = datetime.fromtimestamp(self.clock() + self.token_seconds, timezone.utc)
            return self._json(201, {"token": f"ghs_secret{self.tokens_issued}",
                                    "expires_at": exp.strftime("%Y-%m-%dT%H:%M:%SZ")})
        token = headers["Authorization"].removeprefix("token ")
        if token in self.revoked:
            return self._json(401, {"message": "Bad credentials"})
        if m := re.fullmatch(r"/repos/([^/]+/[^/]+)/commits/([0-9a-f]+)/check-runs\?(.*)", path):
            q = dict(p.split("=", 1) for p in m.group(3).split("&"))
            runs = [r for r in self.runs.values() if r["repo"] == m.group(1) and r["head_sha"] == m.group(2)
                    and r["name"] == q["check_name"] and str(r["app"]["id"]) == q["app_id"]]
            return self._json(200, {"total_count": len(runs), "check_runs": runs})
        if m := re.fullmatch(r"/repos/([^/]+/[^/]+)/check-runs", path):
            assert method == "POST"
            self.next_id += 1
            run = {**data, "id": self.next_id, "repo": m.group(1), "app": {"id": int(APP_ID)}}
            self.runs[run["id"]] = run
            return self._json(201, run)
        if m := re.fullmatch(r"/repos/([^/]+/[^/]+)/check-runs/(\d+)", path):
            assert method == "PATCH" and "head_sha" not in data
            self.runs[int(m.group(2))].update(data)
            return self._json(200, self.runs[int(m.group(2))])
        if "/issues/" in path and self.forbid_comments:
            return self._json(403, {"message": "Resource not accessible by integration"})
        if m := re.fullmatch(r"/repos/([^/]+/[^/]+)/issues/(\d+)/comments(?:\?(.*))?", path):
            key = (m.group(1), int(m.group(2)))
            if method == "POST":
                self.next_id += 1
                c = {"id": self.next_id, "body": data["body"], "performed_via_github_app": {"id": int(APP_ID)}}
                self.comments.setdefault(key, []).append(c)
                return self._json(201, c)
            q = dict(p.split("=", 1) for p in m.group(3).split("&"))
            n, page = int(q["per_page"]), int(q["page"])
            return self._json(200, self.comments.get(key, [])[(page - 1) * n:page * n])
        if m := re.fullmatch(r"/repos/([^/]+/[^/]+)/issues/comments/(\d+)", path):
            for cs in self.comments.values():
                for c in cs:
                    if c["id"] == int(m.group(2)):
                        if method == "DELETE":
                            cs.remove(c)
                            return Response(204, {}, b"")
                        assert method == "PATCH"
                        c["body"] = data["body"]
                        return self._json(200, c)
        return self._json(404, {"message": "Not Found"})

    @staticmethod
    def _json(status, body):
        return Response(status, {"content-type": "application/json"}, json.dumps(body).encode())


class Clock:
    def __init__(self, t=1_800_000_000.0):
        self.t, self.slept = t, []

    def __call__(self):
        return self.t

    def sleep(self, s):
        self.slept.append(s)
        self.t += s


@pytest.fixture
def clock():
    return Clock()


@pytest.fixture
def fake(clock):
    return FakeGitHub(clock)


@pytest.fixture
def app(private_key, fake, clock):
    return GitHubApp(APP_ID, private_key[1], transport=fake, clock=clock, sleep=clock.sleep)


@pytest.fixture
def validate():
    from app_github.checks import validator
    return validator()


class Msg:
    def __init__(self, data, attributes=None):
        self.data = data if isinstance(data, bytes) else json.dumps(data).encode()
        self.attributes = attributes or {}
        self.done = None

    def ack(self):
        self.done = "ack"

    def nack(self):
        self.done = "nack"
