"""One PrEvent in, at most one PrFeatures out (ADR 0027).

    parse and check  ->  action mined?  ->  already published? publish the same message again
                     ->  installation token, the PR  ->  clone/fetch, prepare the miner's setup
                     ->  library.mine_open_pr (the batch miner's own mine_pr)  ->  check  ->  publish

Results (the `result` label of riffle_pr_miner_messages_total):
  published         a PrFeatures message went out
  duplicate         the delivery was published before: the stored message is published again, not mined again
  skipped_action    not opened / synchronize / reopened / ready_for_review
  skipped_closed    the PR is no longer open
  skipped_not_found the repo or PR is gone, or the App can no longer read it
  no_diff           the PR changes no file the miner reads (mine_pr made no row)
  invalid_output    the row breaks its contract (a bug: logged, not retried)
  failed            mining failed on MAX_ATTEMPTS deliveries in a row; the PR stays unranked (fail open)
  dropped           not JSON, or not a PrEvent
Mining errors that may pass (GitHub or git unreachable, rate limits, a head not fetched yet) raise Retry until the
MAX_ATTEMPTS-th delivery. A publish failure propagates: the message is not acknowledged and comes again.
Only the row (numbers and flags) is published. No diff or dependency list leaves the installation unless the account
opted in to external enrichment (enrichment.py); then a failed LLM call leaves its columns null and the message says
llm_status "fail".
"""
from __future__ import annotations

import json
import logging
import os
import time
from datetime import datetime, timezone
from pathlib import Path

import jsonschema

from . import enrichment as enrich_mod
from .github_app import GitHubError

log = logging.getLogger("pr_miner")

MAX_ATTEMPTS = 3
MINED_ACTIONS = ("opened", "synchronize", "reopened", "ready_for_review")
IDS = ("delivery_id", "tenant_id", "repo", "pr_number", "head_sha", "action")
HISTORY_FILE = "history.partial.jsonl"     # earlier rows with sidecars, from the backfill (history.py), optional
HISTORY_CHECK_S = 600                      # how often the bucket is asked whether a repo's history is newer


class Retry(Exception):
    """Nack the message: Pub/Sub delivers it again after its backoff."""


def contracts_dir() -> Path:
    if os.environ.get("CONTRACTS_DIR"):
        return Path(os.environ["CONTRACTS_DIR"])
    here = Path(__file__).resolve()
    for p in (here.parents[1] / "contracts", here.parents[3] / "contracts"):    # image, then repo checkout
        if (p / "pr_features.schema.json").is_file():
            return p
    raise FileNotFoundError("contracts/ not found; set CONTRACTS_DIR")


class Contracts:
    def __init__(self, root: Path | None = None):
        root = root or contracts_dir()
        load = lambda n: json.loads((root / f"{n}.schema.json").read_text(encoding="utf-8"))
        fc = jsonschema.Draft202012Validator.FORMAT_CHECKER
        self.pr_event = jsonschema.Draft202012Validator(load("pr_event"), format_checker=fc)
        self.pr_features = jsonschema.Draft202012Validator(load("pr_features"), format_checker=fc)
        self.mined_dataset = jsonschema.Draft202012Validator(load("mined_dataset"), format_checker=fc)

    def event_problems(self, msg: dict) -> list[str]:
        return [f"{list(e.path)}: {e.message}" for e in self.pr_event.iter_errors(msg)]

    def problems(self, msg: dict) -> list[str]:
        errs = [f"{list(e.path)}: {e.message}" for e in self.pr_features.iter_errors(msg)]
        row = msg.get("row")
        if isinstance(row, dict):
            errs += [f"row{list(e.path)}: {e.message}" for e in self.mined_dataset.iter_errors(row)]
            errs += [f"row.{k} differs from {k}" for k in ("repo", "pr_number", "head_sha") if row.get(k) != msg.get(k)]
        return errs


def utcnow() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _transient(e: Exception) -> bool:
    if isinstance(e, GitHubError):
        return e.status in (0, 403, 429) or e.status >= 500
    return True


def json_safe(row: dict) -> dict:
    """The row as JSON has it (datetimes as ISO strings, NaN as null), so what is checked is what is sent."""
    def fix(v):
        if isinstance(v, float) and v != v:
            return None
        return v
    return json.loads(json.dumps({k: fix(v) for k, v in row.items()}, default=str))


class Miner:
    """Holds the per-repo setups in memory; everything else is injected so tests run without GitHub or Pub/Sub."""

    def __init__(self, app, workspace, publisher, contracts: Contracts, library, settings_factory,
                 now=utcnow, max_attempts: int = MAX_ATTEMPTS, open_pr_limit: int = 200,
                 history_store=None, history_check_s: float = HISTORY_CHECK_S, clock=time.monotonic,
                 enrichment=None):
        self.app, self.ws, self.publisher, self.contracts = app, workspace, publisher, contracts
        self.lib, self.settings_factory = library, settings_factory
        self.now, self.max_attempts, self.open_pr_limit = now, max_attempts, open_pr_limit
        self.setups: dict[tuple[str, str], object] = {}
        # history.HistoryStore (the backfill's rows in the snapshots bucket); None: only a file already in the state dir
        self.history_store, self.history_check_s, self.clock = history_store, history_check_s, clock
        self._history_checked: dict[tuple[str, str], float] = {}
        self.enrichment = enrichment or enrich_mod.Store()      # no store: every account off

    def handle(self, data: bytes, delivery_attempt: int | None = None) -> str:
        try:
            msg = json.loads(data)
        except ValueError:
            log.error("not JSON: dropped")
            return "dropped"
        if not isinstance(msg, dict) or any(not isinstance(msg.get(k), (str, int)) for k in IDS):
            log.error("no delivery_id, tenant_id, repo, pr_number, head_sha or action: dropped")
            return "dropped"
        ctx = {"delivery_id": msg["delivery_id"], "tenant_id": msg["tenant_id"], "repo": msg["repo"],
               "pr_number": msg["pr_number"]}
        problems = self.contracts.event_problems(msg)
        if problems:
            log.error("not a PrEvent: dropped", extra={**ctx, "problems": problems[:5]})
            return "dropped"
        if msg["action"] not in MINED_ACTIONS:
            return "skipped_action"

        done = self.ws.published(msg["delivery_id"])
        if done is not None:
            self.publish(done)
            log.info("already published: published again", extra=ctx)
            return "duplicate"

        try:
            out = self.mine(msg, ctx)
        except Retry:
            raise
        except Exception as e:  # noqa: BLE001  mining failed: retry while it may pass, then fail open
            attempt = delivery_attempt or 1
            if _transient(e) and attempt < self.max_attempts:
                log.warning("mining failed: retrying", extra={**ctx, "attempt": attempt, "error": str(e)[:300]})
                raise Retry() from e
            log.error("mining failed: the PR stays unranked", exc_info=True, extra={**ctx, "attempt": attempt})
            return "failed"
        if isinstance(out, str):
            log.info(out, extra=ctx)
            return out

        problems = self.contracts.problems(out)
        if problems:
            log.error("row breaks its contract: not published", extra={**ctx, "problems": problems[:10]})
            return "invalid_output"
        self.publish(out)
        self.ws.mark_published(msg["delivery_id"], out)
        log.info("published", extra={**ctx, "head_sha": msg["head_sha"], "miner_version": out["miner_version"]})
        return "published"

    def publish(self, message: dict):
        future = self.publisher.publish(
            message, {"tenant_id": message["tenant_id"], "delivery_id": message["delivery_id"],
                      "ordering_key": f"{message['tenant_id']}/{message['repo']}#{message['pr_number']}"})
        if hasattr(future, "result"):
            try:
                future.result(timeout=60)
            except Exception:
                # with message ordering a failed publish pauses its key until resumed
                if hasattr(self.publisher, "resume"):
                    self.publisher.resume(f"{message['tenant_id']}/{message['repo']}#{message['pr_number']}")
                raise

    def mine(self, msg: dict, ctx: dict) -> dict | str:
        tenant, repo, num, head = msg["tenant_id"], msg["repo"], msg["pr_number"], msg["head_sha"]
        token = self.app.installation_token(tenant)
        try:
            pr = self.app.get(token, f"/repos/{repo}/pulls/{num}")
        except GitHubError as e:
            if e.status in (404, 410, 451):
                return "skipped_not_found"
            raise
        if not isinstance(pr, dict):
            raise GitHubError(f"/repos/{repo}/pulls/{num}: not an object")
        if pr.get("state") != "open":
            return "skipped_closed"
        # mined at the event's head, so the row is the PR as this event saw it (row.head_sha == head_sha)
        pr = {**pr, "head": {**(pr.get("head") or {}), "sha": head}}
        owner, name = repo.split("/", 1)

        with self.ws.lock(tenant, repo):
            path = self.ws.sync(tenant, repo, token)
            with self.ws.authorized(path, token):
                state = self.ws.state_dir(tenant, repo)
                self.refresh_history(tenant, repo, state)
                setup = self.lib.prepare_repo(path, owner, name, self.settings_factory(), state_dir=state,
                                              token=token, previous=self.setups.get((tenant, repo)))
                self.setups[(tenant, repo)] = setup
                open_prs = self.app.open_prs(token, repo, self.open_pr_limit)
                st = self.settings_factory()
                enrich = enrich_mod.apply(st, self.enrichment.get(tenant), tenant)
                report: dict = {}
                row = self.lib.mine_open_pr(setup, pr, token, settings=st, open_prs=open_prs,
                                            history_rows=self.history_rows(state, repo), enrich=enrich,
                                            report=report)
        if row is None:
            return "no_diff"
        row = json_safe(row)
        status = report.get("llm_status", "off")
        if status == "fail":
            log.warning("LLM call failed: published without its columns", extra=ctx)
        return {
            "delivery_id": msg["delivery_id"], "tenant_id": tenant, "repo": repo, "pr_number": num,
            "head_sha": head, "action": msg["action"], "miner_version": row.get("miner_version"),
            "mined_at": self.now(), "disabled_sources": list(self.lib.disabled_sources(enrich)),
            "enrichment": "llm" in enrich, "llm_status": status, "row": row,
        }

    def refresh_history(self, tenant: str, repo: str, state: str) -> None:
        """Download the repo's history from the bucket when the state dir lacks it or it is older than the object
        (asked at most every history_check_s per repo). Fail open: on any error the file stays as it was (or absent,
        and the repo-wide columns are null, as without a backfill); the error is logged."""
        if self.history_store is None:
            return
        key, now = (tenant, repo), self.clock()
        last = self._history_checked.get(key)
        if last is not None and now - last < self.history_check_s:
            return
        self._history_checked[key] = now
        try:
            if self.history_store.download_if_newer(tenant, repo, os.path.join(state, HISTORY_FILE)):
                log.info("history downloaded", extra={"tenant_id": tenant, "repo": repo})
        except Exception as e:  # noqa: BLE001  fail open
            self._history_checked.pop(key, None)        # ask again on the next PR
            log.warning("history download failed: repo-wide columns use what is in the state dir (null if nothing)",
                        extra={"tenant_id": tenant, "repo": repo, "error": str(e)[:300]})

    def history_rows(self, state: str, repo: str) -> list[dict] | None:
        """Earlier rows with their sidecars, when the backfill's history (or a batch checkpoint) is in the state dir;
        else None (the repo-wide columns are then null)."""
        path = os.path.join(state, HISTORY_FILE)
        if not os.path.isfile(path):
            return None
        rows = []
        with open(path, encoding="utf-8") as fh:
            for line in fh:
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                if isinstance(r, dict) and str(r.get("repo", "")).lower() == repo.lower():
                    rows.append(r)
        return rows
