"""One ScoreResult in; at most one AI summary written to its explanations row (ADR 0034).

    ranked?  ->  LLM on (LLM_ENABLED and a key)?  ->  installation opted in (tenants.ai_review)?
             ->  reasons stored by the scorer?  ->  not summarised yet?  ->  under the hourly limit?
             ->  PR title and diff from GitHub (optional)  ->  Claude  ->  numbers grounded  ->  llm_* columns

Every "no" acknowledges the message and writes nothing: the dashboard shows the template reasons, which is the whole
product without the LLM. Nothing here can change a score; the scorer never waits for this service.
"""
from __future__ import annotations

import json
import logging
import threading
import time
from collections import defaultdict, deque

log = logging.getLogger("explainer")

MAX_ATTEMPTS = 4      # the scorer writes the reasons just after it publishes; a few redeliveries cover the gap


class Retry(Exception):
    """Nack: Pub/Sub delivers the message again after its backoff."""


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


class Worker:
    def __init__(self, store, llm, github=None, enabled: bool = False, limit: HourlyLimit | None = None,
                 max_attempts: int = MAX_ATTEMPTS):
        self.store, self.llm, self.github, self.enabled = store, llm, github, enabled
        self.limit, self.max_attempts = limit or HourlyLimit(60), max_attempts

    def handle(self, data: bytes, delivery_attempt: int | None = None) -> str:
        try:
            msg = json.loads(data)
        except ValueError:
            return "dropped"
        if not isinstance(msg, dict) or not isinstance(msg.get("tenant_id"), str) \
                or not isinstance(msg.get("delivery_id"), str):
            return "dropped"
        if msg.get("rank_score") is None:
            return "unranked"
        if not self.enabled or self.llm is None:
            return "disabled"
        tenant, delivery = msg["tenant_id"], msg["delivery_id"]
        ctx = {"tenant_id": tenant, "delivery_id": delivery}
        if not self.store.opted_in(tenant):
            return "not_opted_in"
        record = self.store.explanation(tenant, delivery)
        if record is None:
            if (delivery_attempt or 1) < self.max_attempts:
                raise Retry("reasons not stored yet")
            return "no_reasons"                                  # the scorer could not explain this score
        if record["llm_summary"] is not None:
            return "duplicate"
        if not self.limit.take(tenant):
            log.info("hourly LLM limit reached: template reasons only", extra=ctx)
            return "rate_limited"
        facts = None
        if self.github is not None:
            try:
                facts = self.github.pr_facts(tenant, record["repo"], record["pr_number"])
            except Exception:  # noqa: BLE001  the reasons alone are still worth phrasing
                log.warning("PR title and diff not read: summarising the reasons only", exc_info=True, extra=ctx)
        out = self.llm.summarise(record, facts)
        if out is None:
            return "no_summary"
        stored = self.store.save_summary(tenant, delivery, out.summary, out.checklist, out.model)
        log.info("summary written" if stored else "summary already written", extra={**ctx, "model": out.model})
        return "summarised" if stored else "duplicate"
