"""One request from the dashboard's "Ask AI" button; at most one AI summary written to its explanations row
(ADR 0034, made on demand by ADR 0038).

    LLM on (LLM_ENABLED and a provider)?  ->  installation opted in (tenants.ai_review)?
        ->  reasons stored by the scorer?  ->  already summarised (and not regenerate)?  ->  under the hourly limit?
        ->  PR title and diff from GitHub (optional)  ->  LLM  ->  numbers grounded  ->  llm_* columns

Nothing calls the LLM unless a person asked for it on the PR page. Every "no" writes nothing and says why; the
dashboard keeps the plain sentence built from the numbers, which is the whole product without the LLM. Nothing here
can change a score; the scorer never waits for this service.
"""
from __future__ import annotations

import logging
import threading
import time
from collections import defaultdict, deque
from contextlib import contextmanager
from dataclasses import dataclass

log = logging.getLogger("explainer")


class HourlyLimit:
    """At most `per_hour` LLM calls per installation per hour in this process (org_config llm.max_calls_per_hour)."""

    def __init__(self, per_hour: int, clock=time.monotonic):
        self.per_hour, self.clock, self.calls, self.lock = per_hour, clock, defaultdict(deque), threading.Lock()

    def take(self, tenant: str) -> bool:
        now = self.clock()
        with self.lock:
            q = self.calls[tenant]
            while q and now - q[0] >= 3600:
                q.popleft()
            if len(q) >= self.per_hour:
                return False
            q.append(now)
            return True


class KeyedLocks:
    """One lock per delivery_id, so two clicks on the same PR make one LLM call: the second waits for the first and
    then finds its summary."""

    def __init__(self):
        self.mu, self.locks = threading.Lock(), {}

    @contextmanager
    def hold(self, key: str):
        with self.mu:
            entry = self.locks.setdefault(key, [threading.Lock(), 0])
            entry[1] += 1
        try:
            with entry[0]:
                yield
        finally:
            with self.mu:
                entry[1] -= 1
                if entry[1] == 0:
                    del self.locks[key]


@dataclass(frozen=True)
class Outcome:
    """What one request ended in. `result` is the metric label; `summary` is set for `cached` and `summarised`."""
    result: str
    summary: dict | None = None


def _summary(record: dict, cached: bool) -> dict:
    at = record.get("llm_at")
    return {"delivery_id": record["delivery_id"], "summary": record["llm_summary"],
            "checklist": list(record.get("llm_checklist") or []), "model": record.get("llm_model"),
            "at": at.isoformat() if hasattr(at, "isoformat") else at, "cached": cached}


def _own_client(own, timeout: float):
    from explainer import llm
    return llm.OpenAICompatible(own.endpoint, [own.model], api_key=own.api_key, timeout=timeout)


class Worker:
    def __init__(self, store, llm, github=None, enabled: bool = False, limit: HourlyLimit | None = None,
                 own_client=_own_client, own_timeout: float = 30.0):
        self.store, self.llm, self.github, self.enabled = store, llm, github, enabled
        self.limit, self.locks = limit or HourlyLimit(60), KeyedLocks()
        self.own_client, self.own_timeout = own_client, own_timeout

    def _llm_for(self, tenant: str, ctx: dict):
        """The account's own endpoint when it set one (Settings > AI enrichment), else this installation's model.
        An own endpoint that cannot be used gives no summary: its diffs never go to another model instead."""
        own_llm = getattr(self.store, "own_llm", None)
        if own_llm is None:
            return self.llm, False
        try:
            own = own_llm(tenant)
        except Exception as e:  # noqa: BLE001
            log.warning("own LLM endpoint unusable: no summary", extra={**ctx, "error": type(e).__name__})
            return None, True
        return (self.own_client(own, self.own_timeout), True) if own is not None else (self.llm, False)

    def explain(self, tenant: str, delivery: str, regenerate: bool = False) -> Outcome:
        if not self.enabled or self.llm is None:
            return Outcome("disabled")
        ctx = {"tenant_id": tenant, "delivery_id": delivery}
        if not self.store.opted_in(tenant):
            return Outcome("not_opted_in")
        with self.locks.hold(delivery):
            record = self.store.explanation(tenant, delivery)
            if record is None:
                return Outcome("no_reasons")                     # not this installation's, or the scorer wrote none
            if record["llm_summary"] is not None and not regenerate:
                return Outcome("cached", _summary(record, cached=True))
            if not self.limit.take(tenant):
                log.info("hourly LLM limit reached: no summary", extra=ctx)
                return Outcome("rate_limited")
            facts = None
            if self.github is not None:
                try:
                    facts = self.github.pr_facts(tenant, record["repo"], record["pr_number"])
                except Exception:  # noqa: BLE001  the reasons alone are still worth phrasing
                    log.warning("PR title and diff not read: summarising the reasons only", exc_info=True, extra=ctx)
            client, own = self._llm_for(tenant, ctx)
            if client is None:
                return Outcome("no_summary")
            out = client.summarise(record, facts)
            if out is None:
                return Outcome("no_summary")
            at = self.store.save_summary(tenant, delivery, out.summary, out.checklist, out.model, overwrite=regenerate)
            if at is None:                                       # written by another pod meanwhile: show that one
                stored = self.store.explanation(tenant, delivery)
                if stored and stored["llm_summary"] is not None:
                    return Outcome("cached", _summary(stored, cached=True))
                return Outcome("no_summary")
            log.info("summary written", extra={**ctx, "model": out.model, "regenerate": regenerate, "own_endpoint": own})
            return Outcome("summarised", _summary(
                {**record, "llm_summary": out.summary, "llm_checklist": out.checklist, "llm_model": out.model,
                 "llm_at": at}, cached=False))
