"""The history backfill (pr_miner/backfill.py) with fakes for Postgres, GitHub, Pub/Sub and the miner."""
import itertools
from datetime import datetime, timezone

import pytest

from conftest import FakePublisher
from pr_miner import backfill as bf
from pr_miner.github_app import GitHubError
from pr_miner.mining import Contracts

NOW = datetime(2026, 12, 4, 12, 0, tzinfo=timezone.utc)
REQUESTED = datetime(2026, 12, 4, 11, 0, tzinfo=timezone.utc)
SHA = "a" * 40


class FakeStore:
    def __init__(self, requests=None, tenants=("48213",)):
        self.tenants = list(tenants)
        self.queue = list(requests or [])
        self.log, self.rows = [], []

    def active_tenants(self):
        return self.tenants

    def sweep(self, tenant):
        return 0

    def claim(self, tenant):
        for i, r in enumerate(self.queue):
            if r.tenant_id == tenant:
                r.attempts += 1
                return self.queue.pop(i)
        return None

    def done(self, req, rows, rescored):
        self.log.append(("done", req.full_name, rows, rescored))

    def retry(self, req, error, after_s):
        self.log.append(("retry", req.full_name, after_s))

    def failed(self, req, error, rescored):
        self.log.append(("failed", req.full_name, rescored))

    def defer(self, req, until):
        self.log.append(("defer", req.full_name, until))

    def upsert(self, tenant, rows):
        self.rows += [(tenant, r) for r in rows]
        return len(rows)


class FakeApp:
    def __init__(self, remaining=5000, open_prs=None, error=None):
        self.remaining, self.error = remaining, error
        self.open = open_prs if open_prs is not None else [{"number": 7, "head": {"sha": SHA}}]

    def installation_token(self, tenant):
        if self.error:
            raise self.error
        return "token"

    def get(self, token, path, params=None):
        assert path == "/rate_limit"
        return {"resources": {"core": {"remaining": self.remaining, "reset": 1_796_000_000}}}

    def open_prs(self, token, repo, limit):
        return self.open


class FakeWorkspace:
    def __init__(self, tmp_path):
        self.root = tmp_path

    from contextlib import contextmanager

    @contextmanager
    def lock(self, tenant, repo):
        yield

    @contextmanager
    def authorized(self, path, token):
        yield

    def sync(self, tenant, repo, token):
        return str(self.root)

    def state_dir(self, tenant, repo):
        return str(self.root)


class FakeContracts:
    def __init__(self):
        self.real = Contracts()

    class _V:
        def iter_errors(self, row):
            if row.get("broken"):
                class E:
                    path, message = ["broken"], "not allowed"
                yield E()

    mined_dataset = _V()

    def event_problems(self, msg):
        return self.real.event_problems(msg)


class Settings:
    pass


class NoRefresh:
    def __init__(self, *a, **k):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *a):
        pass


@pytest.fixture(autouse=True)
def no_refresher(monkeypatch):
    monkeypatch.setattr(bf, "HeaderRefresher", NoRefresh)


def req(name="acme/payments", attempts=0):
    return bf.Request("48213", 101, name, REQUESTED, attempts)


def job(tmp_path, store, app=None, mine=None, publisher=None, **kw):
    seen = {}

    def mine_repo(path, owner, name, st, out_path=None):
        seen["st"], seen["repo"], seen["out_path"] = st, (owner, name), out_path
        if isinstance(mine, Exception):
            raise mine
        return mine if mine is not None else [{"repo": "acme/payments", "pr_number": 1, "observed_through": None},
                                              {"repo": "acme/payments", "pr_number": 2, "broken": True}]
    j = bf.Backfill(store, app or FakeApp(), FakeWorkspace(tmp_path), publisher or FakePublisher(), FakeContracts(),
                    mine_repo, Settings, now=lambda: NOW, **kw)
    return j, seen


def test_mines_writes_valid_rows_and_rescores_open_prs(tmp_path):
    store, pub = FakeStore([req()]), FakePublisher()
    j, seen = job(tmp_path, store, publisher=pub)
    assert j.run()["done"] == 1
    assert [r["pr_number"] for _, r in store.rows] == [1]                   # the broken row is skipped
    assert store.log == [("done", "acme/payments", 1, 1)]
    st = seen["st"]
    assert (st.window_from, st.window_to, st.max_prs) == ("2026-09-05", "2026-12-04", 500)
    assert not (st.enable_llm or st.enable_semgrep or st.enable_deps_cve or st.enable_szz or st.enable_snapshots)
    assert st.enable_merge_outcome and st.github_tokens == ()
    assert st.min_age_days == 0                                             # recent PRs kept; maturity at training
    msg, attrs = pub.sent[0]
    assert msg["delivery_id"] == f"rescan-48213-101-{int(REQUESTED.timestamp())}:7"
    assert msg["action"] == "synchronize" and msg["head_sha"] == SHA
    assert Contracts().event_problems(msg) == []                            # a real PrEvent
    assert attrs["ordering_key"] == "48213/acme/payments#7"


def test_rescan_ids_are_stable_across_job_retries(tmp_path):
    a, b = FakePublisher(), FakePublisher()
    job(tmp_path, FakeStore([req()]), publisher=a)[0].run()
    job(tmp_path, FakeStore([req(attempts=1)]), publisher=b)[0].run()
    assert a.sent[0][0]["delivery_id"] == b.sent[0][0]["delivery_id"]


def test_low_rate_limit_defers_without_mining(tmp_path):
    store, pub = FakeStore([req(), req("acme/web")]), FakePublisher()
    j, seen = job(tmp_path, store, app=FakeApp(remaining=100), publisher=pub)
    counts = j.run()
    assert counts["deferred"] == 1 and "st" not in seen and pub.sent == []
    assert store.log[0][0] == "defer" and store.log[0][2] == datetime.fromtimestamp(1_796_000_000, timezone.utc)
    assert len(store.queue) == 1                                            # the tenant's turn ended


def test_a_failed_mine_still_rescores_then_retries_with_backoff(tmp_path):
    store, pub = FakeStore([req()]), FakePublisher()
    j, _ = job(tmp_path, store, mine=RuntimeError("git clone failed"), publisher=pub)
    assert j.run()["retry"] == 1
    assert store.log == [("retry", "acme/payments", bf.BACKOFF_S[0])]
    assert len(pub.sent) == 1                                               # fail open: open PRs ranked anyway


def test_gives_up_after_max_attempts(tmp_path):
    store = FakeStore([req(attempts=bf.MAX_ATTEMPTS - 1)])
    j, _ = job(tmp_path, store, mine=RuntimeError("boom"))
    assert j.run()["failed"] == 1
    assert store.log == [("failed", "acme/payments", 1)]


def test_a_repo_that_is_gone_fails_at_once(tmp_path):
    store = FakeStore([req()])
    j, _ = job(tmp_path, store, app=FakeApp(error=GitHubError("gone", 404)))
    assert j.run()["failed"] == 1


def test_tenants_take_turns(tmp_path):
    reqs = [bf.Request("1", 1, "a/one", REQUESTED, 0), bf.Request("1", 2, "a/two", REQUESTED, 0),
            bf.Request("2", 3, "b/one", REQUESTED, 0)]
    store = FakeStore(reqs, tenants=("1", "2"))
    j, _ = job(tmp_path, store, mine=[])
    j.run()
    assert [e[1] for e in store.log] == ["a/one", "b/one", "a/two"]


def test_the_time_budget_stops_the_run(tmp_path):
    ticks = itertools.chain([0, 0, 0], itertools.repeat(10_000))
    store = FakeStore([req(), req("acme/web")])
    j, _ = job(tmp_path, store, mine=[], budget_s=60, clock=lambda: next(ticks))
    j.run()
    assert len(store.log) == 1 and len(store.queue) == 1


def test_live_token_formats_as_the_current_token():
    class App:
        n = 0

        def installation_token(self, tenant):
            App.n += 1
            return f"t{App.n}"
    tok = bf.LiveToken(App(), "1")
    assert tok                                                              # truthy, like a token
    assert f"Bearer {tok}" == "Bearer t2" and f"Bearer {tok}" == "Bearer t3"


@pytest.mark.parametrize("value,kind,out", [
    (None, "boolean", None), (1, "boolean", True), ("false", "boolean", False), (3.0, "bigint", 3),
    (True, "double precision", 1.0), ({"a": 1}, "jsonb", '{"a": 1}'), ("2026-01-01T00:00:00Z", "timestamp with time zone",
                                                                       "2026-01-01T00:00:00Z"),
])
def test_to_column(value, kind, out):
    assert bf.to_column(value, kind) == out
