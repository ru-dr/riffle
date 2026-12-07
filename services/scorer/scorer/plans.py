"""The tenant's plan and what it may use, read from Postgres and cached per tenant for CACHE_SECONDS.

What each plan gets is defined once, in the view plan_entitlements (infra/db/migrations/20261204000001_tenant_plan.sql);
the scorer reads it, it does not repeat it:
  free  the global model only; of the repos turned on (repos.enabled, ADR 0036), the first 5 that had a PR ranked (then
        the earliest added) are ranked, the others are unranked with reason
        plan_limit (stored and shown, never hidden)
  pro   the repo's own model when one is registered; every repo ranked

A tenant with no row (not registered yet) is on free. Fail open: when the plan cannot be read, the PR is scored as on
free with the global model and no repo limit, and the next message tries the read again (a failure is not cached).
"""
from __future__ import annotations

import logging
import os
import threading
import time
from dataclasses import dataclass

log = logging.getLogger("scorer.plans")

# The tenant's entitlements and, when its plan caps repos, the repos inside the cap (earliest added first).
QUERY = """
SELECT e.plan, e.repo_model, e.max_repos,
       CASE WHEN e.max_repos IS NULL THEN NULL ELSE ARRAY(
         SELECT r.full_name FROM repos r WHERE r.tenant_id = %s AND r.enabled
          ORDER BY (SELECT min(s.scored_at) FROM score_results s
                     WHERE s.tenant_id = r.tenant_id AND s.repo = r.full_name
                       AND (s.unranked_reason IS NULL
                            OR s.unranked_reason NOT IN ('plan_limit', 'repo_disabled', 'mode_off'))) NULLS LAST,
                   r.added_at, r.repo_id
          LIMIT e.max_repos)
       END AS ranked_repos
  FROM plan_entitlements e
 WHERE e.plan = COALESCE((SELECT t.plan FROM tenants t WHERE t.tenant_id = %s), 'free')
"""


@dataclass(frozen=True)
class Plan:
    plan: str
    repo_model: bool                    # the repo's own model may score it
    max_repos: int | None = None        # None: no limit
    ranked_repos: tuple[str, ...] = ()  # the repos inside the limit, when there is one

    def ranks(self, repo: str) -> bool:
        """False when the plan's repo limit is full and this repo is not one of the repos inside it."""
        if self.max_repos is None or len(self.ranked_repos) < self.max_repos:
            return True
        return repo.lower() in {r.lower() for r in self.ranked_repos}


# Fail open: the plan could not be read. Global model (as on free), but no repo is held back.
UNKNOWN = Plan(plan="free", repo_model=False)


class PlanStore:
    def __init__(self, store, cache_seconds: float = 300.0, max_tenants: int = 1024, now=time.monotonic):
        self.store, self.cache_seconds, self.max_tenants, self.now = store, cache_seconds, max_tenants, now
        self._cache: dict[str, tuple[float, Plan]] = {}
        self._lock = threading.Lock()

    def get(self, tenant_id: str) -> Plan:
        """Never raises: a failed read gives UNKNOWN, which still scores."""
        now = self.now()
        with self._lock:
            hit = self._cache.get(tenant_id)
            if hit and now - hit[0] < self.cache_seconds:
                return hit[1]
        try:
            _, rows = self.store.query(tenant_id, QUERY, (tenant_id, tenant_id))
            plan_name, repo_model, max_repos, ranked = rows[0]
            plan = Plan(plan=plan_name, repo_model=bool(repo_model), max_repos=max_repos,
                        ranked_repos=tuple(ranked or ()))
        except Exception:  # noqa: BLE001  Postgres down or the migration not applied yet
            log.warning("plan not read for tenant %s; scoring as free without a repo limit", tenant_id,
                        exc_info=True)
            return UNKNOWN
        with self._lock:
            if len(self._cache) >= self.max_tenants:
                self._cache.pop(min(self._cache, key=lambda k: self._cache[k][0]))
            self._cache[tenant_id] = (now, plan)
        return plan


def from_env(store) -> PlanStore:
    return PlanStore(store, cache_seconds=float(os.environ.get("PLAN_CACHE_SECONDS", "300")))
