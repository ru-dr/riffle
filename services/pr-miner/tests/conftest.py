import os
import subprocess
import sys
from concurrent.futures import Future
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
MINER = ROOT / "pipelines" / "ingestion" / "repo_miner"
sys.path.insert(0, str(HERE.parent))     # pr_miner
sys.path.insert(0, str(MINER))           # the repo miner's library, as on the image's PYTHONPATH

# the miner's config reads .env and may start its doctor and auto-update on import; a test never wants them
os.environ["RIFFLE_NO_DOTENV"] = "1"
os.environ["RIFFLE_NO_AUTO_UPDATE"] = "1"
os.environ["RIFFLE_NO_DOCTOR"] = "1"
os.environ["RIFFLE_NO_API_CACHE"] = "1"


def git(repo, *args, date="2025-03-01T00:00:00Z", author="A <a@example.com>"):
    name, _, mail = author.partition(" <")
    env = dict(os.environ, GIT_AUTHOR_NAME=name, GIT_AUTHOR_EMAIL=mail.rstrip(">"),
               GIT_COMMITTER_NAME=name, GIT_COMMITTER_EMAIL=mail.rstrip(">"),
               GIT_AUTHOR_DATE=date, GIT_COMMITTER_DATE=date)
    return subprocess.run(["git", *args], cwd=repo, env=env, check=True, capture_output=True,
                          text=True).stdout.strip()


def commit(repo, msg, files, date, author="A <a@example.com>"):
    for path, text in files.items():
        p = Path(repo) / path
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text)
    git(repo, "add", ".")
    git(repo, "commit", "-qm", msg, date=date, author=author)
    return git(repo, "rev-parse", "HEAD")


@pytest.fixture
def origin(tmp_path):
    """A bare 'GitHub' repo: main with a few squash-merged PRs, and open PR #7 as refs/pull/7/head only."""
    work = tmp_path / "work"
    work.mkdir()
    git(work, "init", "-q", "-b", "main")
    body = "".join(f"def f{i}():\n    return {i}\n" for i in range(12))
    commit(work, "init", {"src/a.py": body, "src/b.py": body}, "2025-01-01T00:00:00Z")
    commit(work, "first (#1)", {"src/b.py": body + "x = 1\n"}, "2025-01-05T00:00:00Z",
           author="Carol <carol@example.com>")
    base = commit(work, "second (#2)", {"src/a.py": body + "y = 2\n"}, "2025-01-10T00:00:00Z")
    git(work, "checkout", "-qb", "pr7")
    head = commit(work, "change a", {"src/a.py": body + "y = 2\ndef new():\n    return 0\n"},
                  "2025-01-12T00:00:00Z", author="Carol <carol@example.com>")
    git(work, "checkout", "-q", "main")
    bare = tmp_path / "origin.git"
    git(tmp_path, "clone", "-q", "--bare", str(work), str(bare))
    git(bare, "update-ref", "refs/pull/7/head", head)
    git(bare, "update-ref", "-d", "refs/heads/pr7")
    return {"bare": str(bare), "work": str(work), "base": base, "head": head}


def pr_object(origin, state="open"):
    return {"number": 7, "state": state, "title": "change a", "body": "Adds new().",
            "created_at": "2025-01-12T00:00:00Z", "user": {"login": "carol", "type": "User"},
            "author_association": "CONTRIBUTOR", "milestone": None, "draft": False,
            "head": {"sha": origin["head"], "ref": "pr7", "repo": {"full_name": "acme/payments"}},
            "base": {"sha": origin["base"], "ref": "main", "repo": {"full_name": "acme/payments"}}}


class FakeApp:
    def __init__(self, pr=None, error=None, open_prs=None):
        self.pr, self.error, self._open = pr, error, open_prs
        self.tokens = 0

    def installation_token(self, tenant):
        self.tokens += 1
        if self.error:
            raise self.error
        return "token"

    def get(self, token, path, params=None):
        return self.pr

    def open_prs(self, token, repo, limit):
        return self._open if self._open is not None else [self.pr]


class FakePublisher:
    def __init__(self, fail=False):
        self.sent, self.fail = [], fail

    def publish(self, message, attributes):
        f = Future()
        if self.fail:
            f.set_exception(RuntimeError("pubsub down"))
        else:
            self.sent.append((message, attributes))
            f.set_result("id")
        return f


def event(origin, action="opened", delivery="72d3162e-cc78-11e3-81ab-4c9367dc0958"):
    return {"delivery_id": delivery, "tenant_id": "48213", "repo": "acme/payments", "pr_number": 7,
            "action": action, "head_sha": origin["head"], "received_at": "2025-01-12T00:00:05Z"}
