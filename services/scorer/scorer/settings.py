"""The tenant's own ranking settings and its repositories turned off, read from Postgres and cached per tenant.

An admin edits them on the dashboard's Settings page (services/app, ADR 0036). They live in two places:
  tenant_settings.config  an org_config document (contracts/org_config.schema.json) with the keys the scorer honours:
                          ranking.mode, rank_bands.percentile.senior_recommended_top_fraction and
                          review_first_top_fraction, rank_bands.min_scored_prs
  repos.enabled           false: the repo's PRs are still scored, stored and shown, unranked with reason repo_disabled

Settings only order and band the queue; they never change what the model sees (that is org_rules, ADR 0019).

Fail open: no row, a document that breaks the schema or its code checks, or a failed read all give the defaults
(org_config's defaults, with no repo turned off), so a PR is always scored. A failed read is not cached, so the next
message tries again; an invalid document is cached like a valid one (it does not change until it is saved again).
"""
from __future__ import annotations

import json
import logging
import os
import threading
import time
from dataclasses import dataclass, field

import jsonschema

from . import ranking

log = logging.getLogger("scorer.settings")

# One row whatever is stored: the settings document (or null) and the repos turned off.
QUERY = """
SELECT (SELECT s.config FROM tenant_settings s WHERE s.tenant_id = %s) AS config,
       ARRAY(SELECT r.full_name FROM repos r WHERE r.tenant_id = %s AND NOT r.enabled ORDER BY r.full_name)
         AS disabled_repos
"""

MODES = ("merge_first", "risk_first")


@dataclass(frozen=True)
class Settings:
    rank_mode: str = ranking.RANK_MODE
    senior_top: float = ranking.SENIOR_RECOMMENDED_TOP_FRACTION
    review_top: float = ranking.REVIEW_FIRST_TOP_FRACTION
    min_scores: int = ranking.MIN_SCORES_FOR_BANDS
    disabled_repos: frozenset[str] = field(default_factory=frozenset)   # lower-cased full names

    def enabled(self, repo: str) -> bool:
        return repo.lower() not in self.disabled_repos


DEFAULTS = Settings()


def from_config(config, validator: jsonschema.protocols.Validator | None) -> Settings:
    """The ranking settings of an org_config document; the defaults when it is missing or invalid."""
    if config is None:
        return DEFAULTS
    if isinstance(config, (str, bytes)):
        config = json.loads(config)
    if validator is not None:
        errors = [f"{list(e.path)}: {e.message}" for e in validator.iter_errors(config)]
        if errors:
            raise ValueError("; ".join(errors[:5]))
    ranking_ = config.get("ranking") or {}
    bands = config.get("rank_bands") or {}
    pct = bands.get("percentile") or {}
    out = Settings(
        rank_mode=ranking_.get("mode", DEFAULTS.rank_mode),
        senior_top=float(pct.get("senior_recommended_top_fraction", DEFAULTS.senior_top)),
        review_top=float(pct.get("review_first_top_fraction", DEFAULTS.review_top)),
        min_scores=int(bands.get("min_scored_prs", DEFAULTS.min_scores)),
    )
    # Checks the schema cannot express (org_config x-riffle-code-checks), and what this scorer builds.
    if out.senior_top > out.review_top:
        raise ValueError("senior_recommended_top_fraction is above review_first_top_fraction")
    if bands.get("mode", "percentile") != "percentile":
        raise ValueError("rank_bands.mode absolute is not built in the scorer")
    if out.rank_mode not in MODES:
        raise ValueError(f"ranking.mode {out.rank_mode!r} is not built in the scorer")
    return out


def org_config_validator(contracts_root=None) -> jsonschema.protocols.Validator:
    from .scoring import contracts_dir
    root = contracts_root or contracts_dir()
    schema = json.loads((root / "org_config.schema.json").read_text(encoding="utf-8"))
    return jsonschema.Draft202012Validator(schema, format_checker=jsonschema.Draft202012Validator.FORMAT_CHECKER)


class SettingsStore:
    def __init__(self, store, validator=None, cache_seconds: float = 60.0, max_tenants: int = 1024,
                 now=time.monotonic):
        self.store, self.validator = store, validator
        self.cache_seconds, self.max_tenants, self.now = cache_seconds, max_tenants, now
        self._cache: dict[str, tuple[float, Settings]] = {}
        self._lock = threading.Lock()

    def get(self, tenant_id: str) -> Settings:
        """Never raises: a failed read gives the defaults, which still score."""
        now = self.now()
        with self._lock:
            hit = self._cache.get(tenant_id)
            if hit and now - hit[0] < self.cache_seconds:
                return hit[1]
        try:
            _, rows = self.store.query(tenant_id, QUERY, (tenant_id, tenant_id))
            config, disabled = rows[0]
        except Exception:  # noqa: BLE001  Postgres down or the migration not applied yet
            log.warning("settings not read for tenant %s; scoring with the defaults", tenant_id, exc_info=True)
            return DEFAULTS
        try:
            got = from_config(config, self.validator)
        except Exception as e:  # noqa: BLE001  never written by the dashboard, which validates first
            log.warning("settings of tenant %s are invalid (%s); ranking with the defaults", tenant_id, e)
            got = DEFAULTS
        got = Settings(rank_mode=got.rank_mode, senior_top=got.senior_top, review_top=got.review_top,
                       min_scores=got.min_scores, disabled_repos=frozenset(r.lower() for r in disabled or ()))
        with self._lock:
            if len(self._cache) >= self.max_tenants:
                self._cache.pop(min(self._cache, key=lambda k: self._cache[k][0]))
            self._cache[tenant_id] = (now, got)
        return got


def from_env(store) -> SettingsStore:
    try:
        validator = org_config_validator()
    except Exception:  # noqa: BLE001  the image lacks the schema: keep scoring, with the code checks only
        log.warning("org_config.schema.json not loaded; settings are checked by code only", exc_info=True)
        validator = None
    return SettingsStore(store, validator=validator,
                         cache_seconds=float(os.environ.get("SETTINGS_CACHE_SECONDS", "60")))
