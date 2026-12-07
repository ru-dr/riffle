"""The mode and ranking settings of each repo and the tenant's disabled repos, read from Postgres and cached per tenant.

An admin edits them on the dashboard's Settings page (services/app, ADR 0036). They live in two places:
  tenant_settings.config  an org_config document (contracts/org_config.schema.json) with the keys the scorer honours: mode,
                          ranking.mode, rank_bands.percentile.senior_recommended_top_fraction and
                          review_first_top_fraction, rank_bands.min_scored_prs
  repos.enabled           false: the repo's PRs are still scored, stored and shown, unranked with reason repo_disabled

Settings only order and band the queue; they never change what the model sees (that is org_rules, ADR 0019).

Fail open: no row, a document that breaks the schema or its code checks, or a failed read all give the defaults
(org_config's defaults, with no repo turned off), so a PR is always scored. A failed read is not cached, so the next
message tries again; an invalid document is cached like a valid one (it does not change until it is saved again).

Per repo, the sources are merged at read time: built-in defaults, the dashboard's document (tenant_settings), the
org's .github/riffle.yml, then the repo's (repo_settings, kept by the app worker). Then organization.locked_keys are
put back from before the repo file, and x-riffle-org-only keys are ignored in repo files. Arrays replace unless marked
x-riffle-merge: union. An invalid merge drops the repo file, then the org file, so a PR is always scored.
"""
from __future__ import annotations

import json
import logging
import os
import threading
import copy
import time
from dataclasses import dataclass, field, replace

import jsonschema

from . import ranking

log = logging.getLogger("scorer.settings")

# One row whatever is stored: the settings document (or null) and the repos turned off.
QUERY = """
SELECT (SELECT s.config FROM tenant_settings s WHERE s.tenant_id = %s) AS config,
       ARRAY(SELECT r.full_name FROM repos r WHERE r.tenant_id = %s AND NOT r.enabled ORDER BY r.full_name)
         AS disabled_repos,
       (SELECT coalesce(jsonb_agg(jsonb_build_object('repo', f.full_name, 'scope', f.scope, 'config', f.config)),
                        '[]'::jsonb)
          FROM repo_settings f WHERE f.tenant_id = %s AND f.config IS NOT NULL) AS files
"""
DEFAULT_LOCKED = ["/organization", "/llm/provider", "/llm/send"]

MODES = ("merge_first", "risk_first")
# org_config mode: shadow scores and logs as usual but the app posts nothing; off stores PRs unranked (mode_off).
RIFFLE_MODES = ("active", "shadow", "off")


@dataclass(frozen=True)
class Settings:
    mode: str = "active"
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
        mode=config.get("mode", DEFAULTS.mode),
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
    if out.mode not in RIFFLE_MODES:
        raise ValueError(f"mode {out.mode!r} is not a Riffle mode")
    if out.rank_mode not in MODES:
        raise ValueError(f"ranking.mode {out.rank_mode!r} is not built in the scorer")
    return out


def org_config_validator(contracts_root=None) -> jsonschema.protocols.Validator:
    from .scoring import contracts_dir
    root = contracts_root or contracts_dir()
    schema = json.loads((root / "org_config.schema.json").read_text(encoding="utf-8"))
    return jsonschema.Draft202012Validator(schema, format_checker=jsonschema.Draft202012Validator.FORMAT_CHECKER)


# ---- merging the sources

@dataclass(frozen=True)
class Marks:
    """JSON pointers the schema marks x-riffle-org-only and x-riffle-merge: union."""
    org_only: frozenset[str] = frozenset()
    union: frozenset[str] = frozenset()
    locked_default: tuple[str, ...] = tuple(DEFAULT_LOCKED)


def marks(schema: dict | None) -> Marks:
    if not schema:
        return Marks()
    org_only, union = set(), set()

    def walk(node, path):
        for k, sub in (node.get("properties") or {}).items():
            p = f"{path}/{k}"
            if sub.get("x-riffle-org-only"):
                org_only.add(p)
            if sub.get("x-riffle-merge") == "union":
                union.add(p)
            walk(sub, p)
    walk(schema, "")
    locked = (((schema.get("properties") or {}).get("organization") or {}).get("properties") or {}).get("locked_keys")
    return Marks(frozenset(org_only), frozenset(union), tuple((locked or {}).get("default", DEFAULT_LOCKED)))


def _merge(base: dict, over: dict, m: Marks, path: str = "") -> dict:
    out = dict(base)
    for k, v in over.items():
        p = f"{path}/{k}"
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = _merge(out[k], v, m, p)
        elif p in m.union and isinstance(v, list) and isinstance(out.get(k), list):
            out[k] = out[k] + [x for x in v if x not in out[k]]
        else:
            out[k] = copy.deepcopy(v)
    return out


def _without(doc: dict, pointers, path: str = "") -> dict:
    return {k: (_without(v, pointers, f"{path}/{k}") if isinstance(v, dict) else v)
            for k, v in doc.items() if f"{path}/{k}" not in pointers}


def _get(doc: dict, pointer: str):
    node = doc
    for part in pointer.strip("/").split("/"):
        if not isinstance(node, dict) or part not in node:
            return None, False
        node = node[part]
    return node, True


def _put(doc: dict, pointer: str, value, present: bool) -> None:
    parts = pointer.strip("/").split("/")
    node = doc
    for part in parts[:-1]:
        if not isinstance(node.get(part), dict):
            if not present:
                return
            node[part] = {}
        node = node[part]
    if present:
        node[parts[-1]] = copy.deepcopy(value)
    else:
        node.pop(parts[-1], None)


def resolve(dashboard: dict | None, org: dict | None, repo: dict | None, m: Marks) -> dict | None:
    """The merged org_config document of one repo; None when no source has one."""
    if dashboard is None and org is None and repo is None:
        return None
    merged = _merge(_merge({}, dashboard or {}, m), org or {}, m)
    if repo:
        before = merged
        merged = _merge(before, _without(repo, m.org_only), m)
        locked, ok = _get(before, "/organization/locked_keys")
        for pointer in (locked if ok and isinstance(locked, list) else m.locked_default):
            if isinstance(pointer, str) and pointer.startswith("/") and pointer != "/":
                _put(merged, pointer, *_get(before, pointer))
    return merged


@dataclass
class _Tenant:
    at: float
    dashboard: dict | None
    org: dict | None
    repos: dict[str, dict]                  # lower-cased full name -> its file
    disabled: frozenset[str]
    resolved: dict[str, Settings] = field(default_factory=dict)


def _doc(v):
    return json.loads(v) if isinstance(v, (str, bytes)) else v


class SettingsStore:
    def __init__(self, store, validator=None, cache_seconds: float = 60.0, max_tenants: int = 1024,
                 now=time.monotonic):
        self.store, self.validator = store, validator
        self.marks = marks(getattr(validator, "schema", None))
        self.cache_seconds, self.max_tenants, self.now = cache_seconds, max_tenants, now
        self._cache: dict[str, _Tenant] = {}
        self._lock = threading.Lock()

    def _read(self, tenant_id: str, now: float) -> _Tenant | None:
        try:
            _, rows = self.store.query(tenant_id, QUERY, (tenant_id, tenant_id, tenant_id))
            config, disabled, files = rows[0]
        except Exception:  # noqa: BLE001  Postgres down or the migration not applied yet
            log.warning("settings not read for tenant %s; scoring with the defaults", tenant_id, exc_info=True)
            return None
        org, repos = None, {}
        for f in _doc(files) or ():
            if f.get("scope") == "org":
                org = _doc(f.get("config"))
            else:
                repos[str(f.get("repo", "")).lower()] = _doc(f.get("config"))
        return _Tenant(now, _doc(config), org, repos, frozenset(r.lower() for r in disabled or ()))

    def _settings(self, tenant_id: str, t: _Tenant, repo: str | None) -> Settings:
        file = t.repos.get(repo.lower()) if repo else None
        tries = [(t.dashboard, t.org, file), (t.dashboard, t.org, None), (t.dashboard, None, None)]
        got = DEFAULTS
        for i, (d, o, r) in enumerate(tries):
            if (i == 1 and file is None) or (i == 2 and t.org is None):
                continue
            try:
                got = from_config(resolve(d, o, r, self.marks), self.validator)
                break
            except Exception as e:  # noqa: BLE001  a file or document that does not merge into valid settings
                log.warning("settings of tenant %s, repo %s are invalid (%s); dropping the next source",
                            tenant_id, repo, e)
                got = DEFAULTS
        return replace(got, disabled_repos=t.disabled)

    def get(self, tenant_id: str, repo: str | None = None) -> Settings:
        """Never raises: a failed read gives the defaults, which still score."""
        now = self.now()
        with self._lock:
            t = self._cache.get(tenant_id)
            if t and now - t.at < self.cache_seconds:
                hit = t.resolved.get((repo or "").lower())
                if hit is not None:
                    return hit
            else:
                t = None
        if t is None:
            t = self._read(tenant_id, now)
            if t is None:
                return DEFAULTS
        got = self._settings(tenant_id, t, repo)
        with self._lock:
            if tenant_id not in self._cache and len(self._cache) >= self.max_tenants:
                self._cache.pop(min(self._cache, key=lambda k: self._cache[k].at))
            if self._cache.get(tenant_id) is not t:
                self._cache[tenant_id] = t
            t.resolved[(repo or "").lower()] = got
        return got


def from_env(store) -> SettingsStore:
    try:
        validator = org_config_validator()
    except Exception:  # noqa: BLE001  the image lacks the schema: keep scoring, with the code checks only
        log.warning("org_config.schema.json not loaded; settings are checked by code only", exc_info=True)
        validator = None
    return SettingsStore(store, validator=validator,
                         cache_seconds=float(os.environ.get("SETTINGS_CACHE_SECONDS", "60")))
