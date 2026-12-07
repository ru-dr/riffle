"""One ScoreResult to one check run named "Riffle" on the PR's head commit.

What the check shows is fixed by ADR 0020: the band only. Never the score, a chance, the reasons or the explanation;
those are for the dashboard. The conclusion is always `neutral`, so the check can never block or fail a PR, and an
unranked result gets a neutral check that says why (fail open).

Idempotent: a head commit has at most one Riffle check run of this App. A result for a commit that already has one
updates it (external_id is the latest delivery_id), so a redelivered message rewrites the same text. A result older
than the one shown (its scored_at is before the check's completed_at) is skipped, so redelivery out of order never
puts an old band back.

In shadow or off mode (the tenant's org_config mode, carried on the result by the scorer) nothing is posted.
"""
from __future__ import annotations

import json
import logging
import os
import threading
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote

from .github import GitHubApp, GitHubError, RateLimited

log = logging.getLogger("app_github")

CHECK_NAME = "Riffle"

BAND_LABELS = {
    "senior_recommended": "Senior review recommended",
    "review_first": "Review first",
    "standard": "Standard",
}
MODE_LABELS = {"merge_first": "merge first", "risk_first": "risk first", "custom": "custom"}
UNRANKED_TEXT = {
    "model_unavailable": "No model was available when this PR was scored.",
    "not_outside_contributor": "Riffle ranks pull requests from outside contributors; this one is from a "
                               "maintainer or a bot.",
    "scoring_failed": "Scoring failed for this commit.",
    "invalid_input": "This PR's data could not be read for scoring.",
    "plan_limit": "Riffle's free plan ranks up to 5 repositories; this one is outside that limit.",
    "repo_disabled": "Ranking is turned off for this repository in Riffle's settings.",
}
# org_config mode values that post nothing to GitHub (mode_off results are never posted, so have no text above).
# A result without a mode (an older scorer) is active.
SILENT_MODES = {"shadow", "off"}
FOOTER = ("Riffle only orders the review queue. This check is always neutral: it never blocks, approves or merges "
          "a pull request.")


class Retry(Exception):
    """Not done; have the message delivered again (GitHub down or rate limited)."""


def contracts_dir() -> Path:
    if os.environ.get("CONTRACTS_DIR"):
        return Path(os.environ["CONTRACTS_DIR"])
    here = Path(__file__).resolve()
    for p in (here.parents[1] / "contracts", here.parents[3] / "contracts"):    # image, then repo checkout
        if (p / "score_result.schema.json").is_file():
            return p
    raise FileNotFoundError("contracts/ not found; set CONTRACTS_DIR")


def validator():
    import jsonschema
    schema = json.loads((contracts_dir() / "score_result.schema.json").read_text(encoding="utf-8"))
    return jsonschema.Draft202012Validator(schema, format_checker=jsonschema.Draft202012Validator.FORMAT_CHECKER)


def _utc(ts: str) -> datetime:
    return datetime.fromisoformat(ts.replace("Z", "+00:00")).astimezone(timezone.utc)


def _iso(dt: datetime) -> str:
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def dashboard_link(base: str, result: dict) -> str:
    """The PR's page on the dashboard."""
    return f"{base.rstrip('/')}/i/{result['tenant_id']}/{result['repo']}/pull/{result['pr_number']}"


def render(result: dict) -> dict:
    """The check run's output for one ScoreResult: title and summary. Only the band (ADR 0020)."""
    when = _iso(_utc(result["scored_at"]))
    if result["unranked_reason"] is None and result["rank_band"] is not None:
        band = BAND_LABELS[result["rank_band"]]
        title = f"Review queue band: {band}"
        lines = [f"Riffle placed this pull request in the **{band}** band of the review queue "
                 f"(ranking: {MODE_LABELS.get(result['rank_mode'], result['rank_mode'])}).",
                 "",
                 f"Updated {when} for commit `{result['head_sha'][:12]}`."]
        if result.get("model_version"):
            lines.append(f"Model: `{result['model_version']}`.")
    else:
        reason = result["unranked_reason"] or "scoring_failed"
        title = "Not ranked"
        lines = [UNRANKED_TEXT.get(reason, "This pull request was not ranked."),
                 "",
                 "It stays in the review queue without a band.",
                 "",
                 f"Updated {when} for commit `{result['head_sha'][:12]}`."]
    lines += ["", FOOTER]
    return {"title": title, "summary": "\n".join(lines)}


def silent_mode(result: dict) -> str | None:
    """shadow or off when the tenant's mode says to post nothing to GitHub, else None (post as usual).

    Only an explicit shadow or off silences the App; a missing or unknown mode keeps today's behaviour."""
    if result.get("unranked_reason") == "mode_off":
        return "off"
    mode = result.get("mode")
    return mode if mode in SILENT_MODES else None


class Poster:
    def __init__(self, github: GitHubApp, validate=None, commenter=None, dashboard_url: str | None = None):
        self.github, self.validate, self.commenter, self.dashboard_url = github, validate, commenter, dashboard_url
        # Striped: one commit's results are posted one at a time, so two deliveries cannot both create a run.
        self._locks = [threading.Lock() for _ in range(64)]

    def _lock(self, key: tuple) -> threading.Lock:
        return self._locks[hash(key) % len(self._locks)]

    def handle(self, data: bytes) -> str:
        """Post or update the check for one message. Returns the result for the metrics; raises Retry when the
        message should be delivered again. Anything GitHub refuses for good (no repo, no permission, uninstalled)
        is acknowledged and logged: delivering it again would not change the answer."""
        try:
            result = json.loads(data)
        except ValueError:
            log.error("not JSON: dropped")
            return "invalid"
        if not isinstance(result, dict):
            log.error("not an object: dropped")
            return "invalid"
        ctx = {k: result.get(k) for k in ("delivery_id", "tenant_id", "repo", "pr_number")}
        if self.validate is not None:
            errors = sorted(self.validate.iter_errors(result), key=lambda e: list(e.path))
            if errors:
                log.error("breaks score_result contract: dropped",
                          extra={**ctx, "error": f"{'/'.join(map(str, errors[0].path))}: {errors[0].message}"})
                return "invalid"
        silent = silent_mode(result)
        if silent is not None:
            log.info(f"{silent} mode: nothing posted to GitHub", extra={**ctx, "rank_band": result["rank_band"],
                                                                         "unranked_reason": result["unranked_reason"]})
            return silent
        try:
            with self._lock((result["tenant_id"], result["repo"], result["head_sha"])):
                outcome = self._post(result)
            if self.commenter is not None and outcome != "stale":
                self._comment(result, ctx)
        except RateLimited as e:
            log.warning("rate limited: redelivering", extra={**ctx, "wait_seconds": round(e.wait_seconds)})
            raise Retry from None
        except GitHubError as e:
            if e.retry:
                log.warning("GitHub unavailable: redelivering", extra={**ctx, "status": e.status})
                raise Retry from None
            log.error("GitHub refused the check run: dropped", extra={**ctx, "status": e.status, "error": str(e)})
            return "rejected"
        log.info("check run " + outcome, extra={**ctx, "rank_band": result["rank_band"],
                                                "unranked_reason": result["unranked_reason"]})
        return outcome

    def _comment(self, result: dict, ctx: dict):
        """The optional PR comment, after the check run. Retryable errors redeliver the message (the check run is
        then updated again, which is harmless); a refusal only loses the comment."""
        try:
            out = self.commenter.post(result)
        except GitHubError as e:
            if e.retry:
                raise
            log.error("GitHub refused the PR comment", extra={**ctx, "status": e.status, "error": str(e)})
            return
        log.info("comment " + out, extra=ctx)

    def _post(self, result: dict) -> str:
        repo, sha, tenant = result["repo"], result["head_sha"], result["tenant_id"]
        out = render(result)
        scored = _utc(result["scored_at"])
        body = {"name": CHECK_NAME, "external_id": result["delivery_id"], "status": "completed",
                "conclusion": "neutral", "completed_at": _iso(scored), "output": out}
        if self.dashboard_url:
            body["details_url"] = dashboard_link(self.dashboard_url, result)
        existing = self._existing(repo, sha, tenant)
        if existing is not None:
            shown = existing.get("completed_at")
            if shown and _utc(shown) > scored.replace(microsecond=0):   # GitHub keeps whole seconds
                return "stale"
            self.github.request("PATCH", f"/repos/{repo}/check-runs/{existing['id']}", tenant, body,
                                endpoint="update_check_run")
            return "updated"
        self.github.request("POST", f"/repos/{repo}/check-runs", tenant, {**body, "head_sha": sha},
                            endpoint="create_check_run")
        return "created"

    def _existing(self, repo: str, sha: str, tenant: str) -> dict | None:
        """This App's Riffle check run on the commit, if any (the newest when there are several)."""
        page = self.github.request(
            "GET", f"/repos/{repo}/commits/{sha}/check-runs?check_name={quote(CHECK_NAME)}"
                   f"&app_id={quote(self.github.app_id)}&filter=all&per_page=100", tenant, endpoint="list_check_runs")
        runs = [r for r in (page or {}).get("check_runs", [])
                if r.get("name") == CHECK_NAME and str((r.get("app") or {}).get("id", self.github.app_id))
                == self.github.app_id]
        return max(runs, key=lambda r: r.get("id", 0)) if runs else None
