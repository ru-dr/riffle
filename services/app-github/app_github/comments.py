"""The optional PR comment: one per PR, edited in place, showing the band only (ADR 0020).

Never the score, a probability, the reasons or the model. A PR whose band is not listed in bands_with_comment, or
that is unranked for a lasting reason (repo off, plan limit, maintainer PR), loses its comment; a passing failure
(scoring failed, no model, bad input) leaves the last comment as it is.
"""
from __future__ import annotations

import logging
import re
import threading
import time

from prometheus_client import Counter

from .checks import BAND_LABELS, FOOTER, _iso, _utc, dashboard_link
from .github import GitHubApp, GitHubError

log = logging.getLogger("app_github.comments")

COMMENTS = Counter("riffle_app_github_comments_total", "PR comment outcomes", ["result"])

MARKER = "<!-- riffle:pr-summary -->"
STATE = re.compile(r"<!-- riffle:state (\S+) (\S+) (\S+) -->")    # band, head sha, scored_at
LASTING = {"repo_disabled", "plan_limit", "not_outside_contributor"}
FORBIDDEN_RECHECK_SECONDS = 3600.0
MAX_PAGES = 10


def render(result: dict, dashboard_url: str | None = None) -> str:
    band, sha, when = result["rank_band"], result["head_sha"], _iso(_utc(result["scored_at"]))
    lines = [MARKER, f"<!-- riffle:state {band} {sha} {when} -->",
             f"**Riffle:** this pull request is in the **{BAND_LABELS[band]}** band of the review queue."]
    if dashboard_url:
        lines += ["", f"[View it in Riffle]({dashboard_link(dashboard_url, result)})"]
    lines += ["", f"<sub>Updated {when} for commit `{sha[:12]}`. {FOOTER}</sub>"]
    return "\n".join(lines)


class Commenter:
    def __init__(self, github: GitHubApp, settings, dashboard_url: str | None = None, clock=None):
        self.github, self.settings, self.dashboard_url = github, settings, dashboard_url
        self.clock = clock or time.monotonic
        self._locks = [threading.Lock() for _ in range(64)]
        self._forbidden: dict[str, float] = {}      # tenant -> when GitHub refused (missing permission)
        self._mu = threading.Lock()

    def post(self, result: dict) -> str:
        """Create, edit or delete the comment for one ScoreResult. GitHubError with retry, and RateLimited, are
        raised for the caller to redeliver; a refusal is logged and answered here."""
        out = self._post(result)
        COMMENTS.labels(out).inc()
        return out

    def _post(self, result: dict) -> str:
        tenant, repo, pr = result["tenant_id"], result["repo"], result["pr_number"]
        if not self.settings.get(tenant).enabled:
            return "off"
        with self._mu:
            since = self._forbidden.get(tenant)
        if since is not None and self.clock() - since < FORBIDDEN_RECHECK_SECONDS:
            return "forbidden"
        band, reason = result.get("rank_band"), result.get("unranked_reason")
        try:
            with self._locks[hash((tenant, repo, pr)) % len(self._locks)]:
                if band is None or reason is not None:
                    if reason not in LASTING:
                        return "skipped"
                    return self._delete(tenant, repo, pr)
                if band not in self.settings.get(tenant).bands:
                    return self._delete(tenant, repo, pr)
                return self._upsert(result)
        except GitHubError as e:
            if e.status != 403 or e.retry:
                raise
            with self._mu:
                first = tenant not in self._forbidden
                self._forbidden[tenant] = self.clock()
            if first:
                log.warning("GitHub refused the PR comment: the installation may not have accepted "
                            "Pull requests: write; posting the check run only",
                            extra={"tenant_id": tenant, "repo": repo, "pr_number": pr})
            return "forbidden"

    def _upsert(self, result: dict) -> str:
        tenant, repo, pr = result["tenant_id"], result["repo"], result["pr_number"]
        body = render(result, self.dashboard_url)
        existing = self._find(tenant, repo, pr)
        if existing is None:
            self.github.request("POST", f"/repos/{repo}/issues/{pr}/comments", tenant, {"body": body},
                                endpoint="create_comment")
            return "created"
        old = existing.get("body") or ""
        if old == body:
            return "unchanged"
        m = STATE.search(old)
        if m and _utc(m.group(3)) > _utc(result["scored_at"]).replace(microsecond=0):
            return "stale"
        self.github.request("PATCH", f"/repos/{repo}/issues/comments/{existing['id']}", tenant, {"body": body},
                            endpoint="update_comment")
        return "updated"

    def _delete(self, tenant: str, repo: str, pr: int) -> str:
        existing = self._find(tenant, repo, pr)
        if existing is None:
            return "skipped"
        self.github.request("DELETE", f"/repos/{repo}/issues/comments/{existing['id']}", tenant,
                            endpoint="delete_comment")
        return "deleted"

    def _find(self, tenant: str, repo: str, pr: int) -> dict | None:
        """This App's comment on the PR (the oldest if there are several)."""
        for page in range(1, MAX_PAGES + 1):
            got = self.github.request("GET", f"/repos/{repo}/issues/{pr}/comments?per_page=100&page={page}",
                                      tenant, endpoint="list_comments") or []
            for c in got:
                app = c.get("performed_via_github_app") or {}
                if MARKER in (c.get("body") or "") and str(app.get("id", "")) == self.github.app_id:
                    return c
            if len(got) < 100:
                return None
        return None
