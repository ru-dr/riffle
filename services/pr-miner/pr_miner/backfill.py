"""History backfill when a repo is enabled (ADR 0040): `python -m pr_miner backfill`, run by the repo-backfill CronJob.

    for each active tenant:   queue its enabled repos that have no request yet (repos from before the migration)
    until nothing is due:     claim one request  ->  rate limit low? defer it
                              ->  clone, mine its recent closed PRs with the batch miner (mine_repo, window mode)
                              ->  check each row against mined_dataset, upsert it into mined_prs (tenant RLS)
                              ->  the rows WITH their sidecars (mine_repo's checkpoint) to the snapshots bucket as the
                                  pr-miner's history.partial.jsonl (pr_miner/history.py, ADR 0044)
                              ->  publish one PrEvent per open PR to pr-events, so the scorer ranks them again
                              ->  done, or retried with backoff, then failed

Requests come from a trigger on repos (infra/db/migrations/20261211000001_repo_backfills.sql): a repo inserted
enabled or switched from off to on becomes `pending`. One repo is mined at a time (the CronJob forbids overlap).
Fail open: a failed backfill leaves the repo as it was, and its open PRs are still rescored. The LLM, Semgrep, OSV
and SZZ are off; nothing leaves the installation but the PrEvents, which carry ids only.
"""
from __future__ import annotations

import json
import logging
import os
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from .github_app import GitHubError
from .history import FILE as HISTORY_FILE, sidecars_from_checkpoint, with_sidecars, write_rows
from .mining import json_safe
from .workspace import _HEADER_KEY, auth_header, git

log = logging.getLogger("pr_miner.backfill")

MAX_ATTEMPTS = 3
BACKOFF_S = (300, 1800, 7200)        # after attempt 1, 2, 3
LEASE_S = 4 * 3600                   # a `running` request older than this was left by a killed pod: claim it again
KEY = ("tenant_id", "repo", "pr_number")
NOT_FROM_ROW = {"mined_pr_id", "tenant_id", "inserted_at"}


@dataclass
class Request:
    tenant_id: str
    repo_id: int
    full_name: str
    requested_at: datetime
    attempts: int


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


# ---------------------------------------------------------------- Postgres

class Store:
    """repo_backfills and mined_prs. Each tenant's statements run with app.tenant_id set, so row-level security keeps
    the job to that tenant's rows; listing the active tenants needs riffle_lifecycle (db-migrate grants.sql)."""

    def __init__(self, conninfo: str):
        import psycopg
        self.conn = psycopg.connect(conninfo, autocommit=False, connect_timeout=10)
        self._types: dict[str, str] | None = None

    def _tx(self, tenant_id: str, fn):
        with self.conn.transaction():
            self.conn.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant_id,))
            return fn(self.conn)

    def active_tenants(self) -> list[str]:
        return [r[0] for r in self._tx("", lambda c: c.execute(
            "SELECT tenant_id FROM tenants WHERE status = 'active' ORDER BY tenant_id").fetchall())]

    def sweep(self, tenant_id: str) -> int:
        """Queue the tenant's enabled repos that have no request (those enabled before the trigger existed)."""
        return self._tx(tenant_id, lambda c: c.execute(
            "INSERT INTO repo_backfills (tenant_id, repo_id, full_name) "
            "SELECT tenant_id, repo_id, full_name FROM repos r WHERE r.tenant_id = %s AND r.enabled "
            "AND NOT EXISTS (SELECT 1 FROM repo_backfills b WHERE b.tenant_id = r.tenant_id AND b.repo_id = r.repo_id) "
            "ON CONFLICT DO NOTHING", (tenant_id,)).rowcount)

    def claim(self, tenant_id: str) -> Request | None:
        row = self._tx(tenant_id, lambda c: c.execute(
            "UPDATE repo_backfills b SET status = 'running', started_at = now(), attempts = b.attempts + 1 "
            "FROM (SELECT tenant_id, repo_id FROM repo_backfills WHERE tenant_id = %s AND not_before <= now() "
            "      AND (status = 'pending' OR (status = 'running' AND started_at < now() - make_interval(secs => %s))) "
            "      ORDER BY requested_at LIMIT 1 FOR UPDATE SKIP LOCKED) d "
            "WHERE b.tenant_id = d.tenant_id AND b.repo_id = d.repo_id "
            "RETURNING b.tenant_id, b.repo_id, b.full_name, b.requested_at, b.attempts",
            (tenant_id, LEASE_S)).fetchone())
        return Request(*row) if row else None

    def _set(self, req: Request, sql: str, args: tuple):
        self._tx(req.tenant_id, lambda c: c.execute(
            f"UPDATE repo_backfills SET {sql} WHERE tenant_id = %s AND repo_id = %s", (*args, req.tenant_id, req.repo_id)))

    def done(self, req: Request, rows: int, rescored: int):
        self._set(req, "status = 'done', finished_at = now(), rows_written = %s, rescored = %s, error = NULL",
                  (rows, rescored))

    def retry(self, req: Request, error: str, after_s: int):
        self._set(req, "status = 'pending', not_before = now() + make_interval(secs => %s), error = %s",
                  (after_s, error[:1000]))

    def failed(self, req: Request, error: str, rescored: int):
        self._set(req, "status = 'failed', finished_at = now(), rescored = %s, error = %s", (rescored, error[:1000]))

    def defer(self, req: Request, until: datetime):
        """Not an attempt: the rate limit was low, so the request waits for the reset."""
        self._set(req, "status = 'pending', not_before = %s, attempts = greatest(attempts - 1, 0)", (until,))

    def mined_types(self) -> dict[str, str]:
        if self._types is None:
            rows = self._tx("", lambda c: c.execute(
                "SELECT column_name, data_type FROM information_schema.columns "
                "WHERE table_schema = current_schema() AND table_name = 'mined_prs'").fetchall())
            self._types = {n: t for n, t in rows if n not in NOT_FROM_ROW}
        return self._types

    def upsert(self, tenant_id: str, rows: list[dict]) -> int:
        """Insert the tenant's rows, or update a PR's row when this one is observed as late or later (labels only
        move forward; the outcome labeller may have written a later one). One transaction for the repo."""
        if not rows:
            return 0
        types = self.mined_types()
        cols = sorted({c for r in rows for c in r if c in types} - {"tenant_id"})
        names = ["tenant_id", *cols]
        quoted = ", ".join(json.dumps(n) for n in names)
        sets = ", ".join(f"{json.dumps(c)} = EXCLUDED.{json.dumps(c)}" for c in cols if c not in KEY)
        sql = (f"INSERT INTO mined_prs ({quoted}) VALUES ({', '.join(['%s'] * len(names))}) "
               f"ON CONFLICT ON CONSTRAINT mined_prs_one_row_per_pr DO UPDATE SET {sets} "
               f"WHERE mined_prs.observed_through IS NULL OR EXCLUDED.observed_through IS NULL "
               f"OR EXCLUDED.observed_through >= mined_prs.observed_through")
        vals = [[tenant_id, *(to_column(r.get(c), types[c]) for c in cols)] for r in rows]

        def run(c):
            n = 0
            with c.cursor() as cur:
                for v in vals:
                    cur.execute(sql, v)
                    n += cur.rowcount
            return n
        return self._tx(tenant_id, run)


def to_column(v, data_type: str):
    """A JSON-safe row value in its column's type. Null stays null; nothing else becomes null."""
    if v is None:
        return None
    if data_type == "boolean":
        if isinstance(v, str):
            return v.lower() in ("true", "t", "1")
        return bool(v)
    if data_type == "bigint":
        return int(float(v))
    if data_type == "double precision":
        return float(v)
    if data_type.startswith("timestamp"):
        return v
    if isinstance(v, (dict, list)):
        return json.dumps(v)
    return str(v) if not isinstance(v, str) else v


# ---------------------------------------------------------------- the installation token, kept fresh

class LiveToken(str):
    """The installation token as the miner's GitHubAPI uses it (f"Bearer {token}"): formatting it asks the App for
    the current token, which is renewed five minutes before it expires, so a mine longer than an hour keeps going."""

    def __new__(cls, app, tenant_id: str):
        obj = super().__new__(cls, app.installation_token(tenant_id))
        obj._app, obj._tenant = app, tenant_id
        return obj

    def __format__(self, spec):
        return format(self._app.installation_token(self._tenant), spec)

    def __str__(self):
        return self._app.installation_token(self._tenant)


class HeaderRefresher:
    """Rewrites the clone's git extraheader with the current token every `every_s` while a mine runs (the miner's
    own git fetches of PR heads read it)."""

    def __init__(self, app, tenant_id: str, path: str, every_s: float = 1200):
        self.app, self.tenant, self.path, self.every = app, tenant_id, path, every_s
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self._run, daemon=True)

    def _run(self):
        while not self.stop.wait(self.every):
            try:
                git("config", "--local", _HEADER_KEY, auth_header(self.app.installation_token(self.tenant)),
                    cwd=self.path)
            except Exception:  # noqa: BLE001  the next round tries again
                log.warning("token refresh for git failed", exc_info=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *exc):
        self.stop.set()
        self.thread.join(timeout=5)


# ---------------------------------------------------------------- the job

class Backfill:
    """Everything external is injected, so tests run without GitHub, Pub/Sub, Postgres or the miner."""

    def __init__(self, store, app, workspace, publisher, contracts, mine_repo, settings_factory,
                 days: int = 90, max_prs: int = 500, rate_reserve: int = 1500, open_pr_limit: int = 500,
                 budget_s: float = 3 * 3600, now=utcnow, clock=time.monotonic, history_store=None):
        self.store, self.app, self.ws, self.publisher, self.contracts = store, app, workspace, publisher, contracts
        self.mine_repo, self.settings_factory = mine_repo, settings_factory
        self.days, self.max_prs, self.rate_reserve, self.open_pr_limit = days, max_prs, rate_reserve, open_pr_limit
        self.budget_s, self.now, self.clock = budget_s, now, clock
        self.history_store = history_store          # None: the history is not handed to the pr-miner

    def run(self) -> dict:
        start, counts = self.clock(), {"done": 0, "retry": 0, "failed": 0, "deferred": 0, "queued": 0}
        tenants = self.store.active_tenants()
        for t in tenants:
            counts["queued"] += self.store.sweep(t)
        waiting = list(tenants)
        while waiting and self.clock() - start < self.budget_s:
            for t in list(waiting):             # one request per tenant per round (fair shares)
                if self.clock() - start >= self.budget_s:
                    break
                req = self.store.claim(t)
                if req is None:
                    waiting.remove(t)
                    continue
                result = self.handle(req)
                counts[result] += 1
                if result == "deferred":        # the installation's rate limit is low: its turn ends this run
                    waiting.remove(t)
        log.info("backfill run finished", extra=counts)
        return counts

    def handle(self, req: Request) -> str:
        ctx = {"tenant_id": req.tenant_id, "repo": req.full_name, "attempt": req.attempts}
        try:
            token = self.app.installation_token(req.tenant_id)
            reset = self.rate_low(token)
            if reset is not None:
                self.store.defer(req, reset)
                log.info("rate limit low: deferred", extra={**ctx, "until": reset.isoformat()})
                return "deferred"
        except Exception as e:  # noqa: BLE001  GitHub unreachable or the App lost the installation
            return self.fail(req, e, ctx, rescored=0)

        try:
            written = self.backfill(req)
        except Exception as e:  # noqa: BLE001  fail open: rescore anyway, then retry or give up
            rescored = self.rescore_quietly(req, ctx)
            return self.fail(req, e, ctx, rescored)
        rescored = self.rescore_quietly(req, ctx)
        self.store.done(req, written, rescored)
        log.info("backfilled", extra={**ctx, "rows": written, "rescored": rescored})
        return "done"

    def fail(self, req: Request, e: Exception, ctx: dict, rescored: int) -> str:
        err = f"{type(e).__name__}: {e}"
        if req.attempts < MAX_ATTEMPTS and not (isinstance(e, GitHubError) and e.status in (404, 410, 451)):
            after = BACKOFF_S[min(req.attempts, len(BACKOFF_S)) - 1]
            self.store.retry(req, err, after)
            log.warning("backfill failed: retrying", extra={**ctx, "error": err[:300], "after_s": after})
            return "retry"
        self.store.failed(req, err, rescored)
        log.error("backfill failed: giving up", extra={**ctx, "error": err[:300]})
        return "failed"

    def rate_low(self, token: str) -> datetime | None:
        """The reset time when fewer than rate_reserve core requests are left, so live mining keeps its share."""
        data = self.app.get(token, "/rate_limit")
        core = ((data or {}).get("resources") or {}).get("core") or {}
        remaining, reset = core.get("remaining"), core.get("reset")
        if remaining is None or remaining >= self.rate_reserve:
            return None
        return datetime.fromtimestamp(int(reset or 0), timezone.utc) if reset else self.now() + timedelta(hours=1)

    def settings(self, token, state_dir: str):
        st = self.settings_factory()
        st.github_token, st.github_tokens = token, ()
        st.enable_llm = st.enable_semgrep = st.enable_deps_cve = st.enable_szz = st.enable_snapshots = False
        st.enable_merge_outcome = True
        today = self.now().date()
        st.window_from, st.window_to = (today - timedelta(days=self.days)).isoformat(), today.isoformat()
        st.max_prs = self.max_prs
        # Keep PRs closed recently too. The miner's min_age_days (90) leaves out PRs whose labels are not mature,
        # which with a 90-day window left nothing at all. Maturity is decided at training time from
        # observed_through (pipelines/training/outcome_features.py `mature`), and the outcome labeller moves
        # observed_through forward as outcomes settle, so a recent row serves as history now and as a label later.
        st.min_age_days = 0
        st.ci_cache_dir = state_dir
        return st

    def backfill(self, req: Request) -> int:
        owner, name = req.full_name.split("/", 1)
        token = LiveToken(self.app, req.tenant_id)
        with self.ws.lock(req.tenant_id, req.full_name):
            path = self.ws.sync(req.tenant_id, req.full_name, str(token))
            state = self.ws.state_dir(req.tenant_id, req.full_name)
            # out_path: mine_repo keeps its crash-safe checkpoint (<out>.partial.jsonl), whose lines are the rows
            # before finish_row() strips their sidecars; the pr-miner's repo-wide columns need exactly those
            out = os.path.join(state, "backfill")
            with self.ws.authorized(path, str(token)), HeaderRefresher(self.app, req.tenant_id, path):
                rows = self.mine_repo(path, owner, name, self.settings(token, state), out_path=out)
        good, bad = [], 0
        for r in rows or []:
            r = json_safe(r)
            problems = [f"{list(e.path)}: {e.message}" for e in self.contracts.mined_dataset.iter_errors(r)]
            if problems:
                bad += 1
                log.error("row breaks mined_dataset: skipped",
                          extra={"tenant_id": req.tenant_id, "repo": req.full_name, "pr_number": r.get("pr_number"),
                                 "problems": problems[:5]})
                continue
            good.append(r)
        n = self.store.upsert(req.tenant_id, good)
        log.info("rows written", extra={"tenant_id": req.tenant_id, "repo": req.full_name, "mined": len(rows or []),
                                         "written": n, "invalid": bad})
        self.hand_over_history(req, out + ".partial.jsonl", good)
        return n

    def hand_over_history(self, req: Request, ckpt: str, rows: list[dict]) -> None:
        """Upload the valid rows, with their sidecars put back from the checkpoint, for the pr-miner; then drop the
        checkpoint (the next backfill of the repo mines afresh, as a clean batch run removes its own). Fail open: the
        rows are already in mined_prs, so an upload error is logged and the request still counts as done; the
        pr-miner's repo-wide columns stay null (or as old as its last download)."""
        ctx = {"tenant_id": req.tenant_id, "repo": req.full_name}
        try:
            if self.history_store is None:
                return
            rows = with_sidecars(rows, sidecars_from_checkpoint(ckpt, req.full_name))
            path = os.path.join(os.path.dirname(ckpt), HISTORY_FILE)
            write_rows(path, rows)
            key = self.history_store.upload(req.tenant_id, req.full_name, path)
            log.info("history handed to the pr-miner", extra={**ctx, "rows": len(rows), "object": key})
        except Exception:  # noqa: BLE001
            log.error("history upload failed: live rows keep null repo-wide columns", exc_info=True, extra=ctx)
        finally:
            try:
                os.remove(ckpt)
            except OSError:
                pass

    def rescore_quietly(self, req: Request, ctx: dict) -> int:
        try:
            return self.rescore(req)
        except Exception:  # noqa: BLE001  the PRs keep their last rank; the next event ranks them
            log.warning("rescore failed", exc_info=True, extra=ctx)
            return 0

    def rescore(self, req: Request) -> int:
        """One PrEvent (synchronize, at the PR's current head) per open PR. The delivery id is fixed per request
        and PR, so a retried job sends the same ids and the scorer's idempotency holds."""
        token = self.app.installation_token(req.tenant_id)
        prs = self.app.open_prs(token, req.full_name, self.open_pr_limit) or []
        epoch = int(req.requested_at.timestamp())
        received = self.now().strftime("%Y-%m-%dT%H:%M:%SZ")
        futures = []
        for pr in prs:
            sha = (pr.get("head") or {}).get("sha")
            if not sha or not isinstance(pr.get("number"), int):
                continue
            msg = {"delivery_id": f"rescan-{req.tenant_id}-{req.repo_id}-{epoch}:{pr['number']}",
                   "tenant_id": req.tenant_id, "repo": req.full_name, "pr_number": pr["number"],
                   "action": "synchronize", "head_sha": sha, "received_at": received}
            if self.contracts.event_problems(msg):
                log.error("rescan event breaks pr_event: not sent", extra={"tenant_id": req.tenant_id,
                                                                            "repo": req.full_name, "pr_number": pr["number"]})
                continue
            futures.append(self.publisher.publish(msg, {
                "tenant_id": req.tenant_id, "delivery_id": msg["delivery_id"], "schema": "pr_event/1.0",
                "ordering_key": f"{req.tenant_id}/{req.full_name}#{pr['number']}"}))
        for f in futures:
            if hasattr(f, "result"):
                f.result(timeout=60)
        return len(futures)


def run() -> int:
    """The CronJob's entry point: one pass over what is due, then exit."""
    from . import history, mining
    from .runtime import Publisher, load_library, setup_logging
    from .github_app import GitHubApp
    from .workspace import Workspace

    setup_logging()
    os.environ.setdefault("RIFFLE_NO_API_CACHE", "1")
    env = os.environ
    _, settings = load_library()
    import mine_repo  # noqa: PLC0415  on PYTHONPATH in the image

    job = Backfill(
        store=Store(env["RIFFLE_DB_DSN"]),
        app=GitHubApp(env.get("GITHUB_APP_ID", ""), env.get("GITHUB_APP_PRIVATE_KEY", "")),
        workspace=Workspace(env.get("CACHE_DIR", "/tmp/pr-miner")),
        publisher=Publisher(env["PUBSUB_PROJECT_ID"], env.get("TOPIC_PR_EVENTS", "pr-events")),
        contracts=mining.Contracts(), mine_repo=mine_repo.mine_repo, settings_factory=settings,
        days=int(env.get("BACKFILL_DAYS", "90")), max_prs=int(env.get("BACKFILL_MAX_PRS", "500")),
        rate_reserve=int(env.get("BACKFILL_RATE_RESERVE", "1500")),
        budget_s=float(env.get("BACKFILL_BUDGET_SECONDS", str(3 * 3600))),
        history_store=history.from_env(env))
    job.run()        # a failed request is recorded in repo_backfills; the Job itself succeeded
    return 0
