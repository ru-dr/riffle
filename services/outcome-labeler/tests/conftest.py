import copy
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
sys.path.insert(0, str(HERE.parent))                                            # outcome_labeler
sys.path.insert(0, str(ROOT / "pipelines" / "ingestion" / "repo_miner"))        # the miner, as in the image

from outcome_labeler.github import GitHubError  # noqa: E402

TENANT, REPO = "48213", "acme-corp/payments"
MERGED_AT = "2026-11-25T16:40:00Z"
MERGE_SHA = "c0ffee" + "0" * 31 + "042"
HEAD_SHA = "b7d2e4f1" + "0" * 32
OWN = ["a1" + "0" * 38, "a2" + "0" * 38]


def utc(s: str) -> datetime:
    return datetime.fromisoformat(s.replace("Z", "+00:00")).astimezone(timezone.utc)


def pr42(**kw):
    pr = {"number": 42, "title": "Add retry to payment webhook handler", "user": {"login": "dev-jane", "type": "User"},
          "created_at": "2026-11-20T14:02:11Z", "closed_at": MERGED_AT, "merged_at": MERGED_AT,
          "merge_commit_sha": MERGE_SHA, "head": {"sha": HEAD_SHA}, "base": {"ref": "main"}}
    pr.update(kw)
    return pr


APPROVED = [{"event": "reviewed", "state": "approved", "user": {"login": "rev", "type": "User"},
             "author_association": "MEMBER", "submitted_at": "2026-11-21T10:00:00Z", "body": "looks good"},
            {"event": "merged", "actor": {"login": "rev"}, "created_at": MERGED_AT}]


class FakeGitHub:
    """github(tenant, repo) -> a repo reader, with what each call would return from GitHub."""

    def __init__(self):
        self.prs = {42: pr42()}
        self.timelines = {42: APPROVED}
        self.pr_commit_list = {42: list(OWN)}
        self.files = {42: ["src/payments/webhook.py", "CHANGELOG.md"]}
        self.commits = {}
        self.ci_by_sha = {}
        self.fail = False
        self.reads = []

    def __call__(self, tenant, repo):
        assert tenant == TENANT and repo == REPO
        return self

    def _read(self, what):
        self.reads.append(what)
        if self.fail:
            raise GitHubError("GitHub unreachable")

    def pr(self, n):
        self._read(("pr", n))
        return copy.deepcopy(self.prs[n])

    def timeline(self, n):
        self._read(("timeline", n))
        return copy.deepcopy(self.timelines.get(n))

    def pr_commits(self, n):
        self._read(("commits", n))
        return list(self.pr_commit_list[n])

    def pr_files(self, n):
        self._read(("files", n))
        return list(self.files[n])

    def commit(self, sha):
        self._read(("commit", sha))
        return copy.deepcopy(self.commits[sha])

    def ci(self, sha, push_only):
        self._read(("ci", sha, push_only))
        return self.ci_by_sha.get(sha, (None, None))

    def add_commit(self, sha, message, when, files):
        self.commits[sha] = {"sha": sha, "message": message, "committed_at": when, "files": files}


class FakeStore:
    """outcome_prs and mined_prs in memory, copied in and out like rows."""

    def __init__(self, mined_rows=((TENANT, REPO, 42),)):
        self.states = {}
        self.mined = {k: {} for k in mined_rows}

    def get(self, t, r, n):
        return copy.deepcopy(self.states.get((t, r, n)))

    def put(self, s):
        self.states[(s.tenant_id, s.repo, s.pr_number)] = copy.deepcopy(s)

    def merged_since(self, t, r, since):
        return [copy.deepcopy(s) for (tt, rr, _), s in sorted(self.states.items())
                if (tt, rr) == (t, r) and s.merged_at is not None and s.merged_at >= since]

    def by_merge_sha(self, t, r, sha):
        return [copy.deepcopy(s) for (tt, rr, _), s in self.states.items()
                if (tt, rr) == (t, r) and s.merge_commit_sha == sha]

    def unsettled(self, t, limit=1000):
        return [copy.deepcopy(s) for (tt, _, _), s in self.states.items() if tt == t and not s.settled][:limit]

    def write_mined(self, t, r, n, cols):
        if (t, r, n) not in self.mined:
            return False
        self.mined[(t, r, n)].update(cols)
        return True


class Clock:
    def __init__(self, at=MERGED_AT):
        self.at = utc(at)

    def __call__(self):
        return self.at

    def set(self, s):
        self.at = utc(s)


class Msg:
    def __init__(self, data, attributes=None):
        self.data = data if isinstance(data, bytes) else json.dumps(data).encode()
        self.attributes = attributes or {}
        self.done = None

    def ack(self):
        self.done = "ack"

    def nack(self):
        self.done = "nack"


def event(kind, **kw):
    ev = {"delivery_id": "d-1", "tenant_id": TENANT, "repo": REPO, "kind": kind, "received_at": "2026-11-25T16:40:01Z"}
    if kind == "pr_closed":
        ev.update(pr_number=42, head_sha=HEAD_SHA, merged=True, merge_commit_sha=MERGE_SHA, closed_at=MERGED_AT,
                  merged_at=MERGED_AT, base_ref="main", default_branch="main")
    elif kind == "pr_reopened":
        ev.update(pr_number=42, head_sha=HEAD_SHA, base_ref="main", default_branch="main")
    elif kind == "push":
        ev.update(default_branch="main", before=MERGE_SHA, after="f" * 40, commit_shas=[])
    elif kind == "check_suite":
        ev.update(head_sha=MERGE_SHA, default_branch="main", conclusion="failure")
    ev.update(kw)
    return ev


@pytest.fixture
def validator():
    import jsonschema
    schema = json.loads((ROOT / "contracts" / "outcome_event.schema.json").read_text(encoding="utf-8"))
    return jsonschema.Draft202012Validator(schema, format_checker=jsonschema.Draft202012Validator.FORMAT_CHECKER)


@pytest.fixture
def rig():
    from outcome_labeler.labeler import Labeler
    gh, store, clock = FakeGitHub(), FakeStore(), Clock()
    lab = Labeler(store, gh, now=clock, settle_seconds=float("inf"))
    return lab, gh, store, clock
