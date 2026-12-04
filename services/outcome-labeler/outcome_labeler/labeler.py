"""Turns outcome events into the label columns of mined_prs, with the repo miner's own label code (ADR 0033).

    pr_closed    read the PR, its timeline, commits and files as the GitHub App; merge-outcome labels
                 (merge_labels.build_merge_labels, rules only: the LLM is never called); for an unmerged PR the
                 head commit's CI decides label_ci_technical, as in the miner
    pr_reopened  clear the PR's outcome: an open PR's labels are null
    push         read each pushed commit and test it against the repo's PRs merged within the lookahead (90 days)
                 with the miner's revert and hotfix rules (labels.revert_matcher, labels.hotfix_matcher)
    check_suite  a suite finished on a merge commit: read its CI as the miner does (push runs only)

After each change the PR's columns are recomputed with labels.outcome_labels, observed through now, and written to
its mined_prs row. Windows close with time, not with events: the tenant's unsettled PRs are rewritten at most once per
SETTLE_SECONDS, when one of its events arrives (and by `python -m outcome_labeler settle <tenant>`).

Null is not a pass: a CI verdict never seen stays null (ci_observed false), a timeline that could not be read leaves
the timeline labels null, and a delay not found is null (days_to_revert), with revert_window_closed saying whether
that null is final.
"""
from __future__ import annotations

import logging
import time
from datetime import datetime, timedelta, timezone

from . import miner
from .github import GitHubError
from .store import PrState

log = logging.getLogger("outcome_labeler")

POST_MERGE = tuple(miner.labels.POST_MERGE_COLUMNS)
MERGE = tuple(miner.merge_labels.COLUMNS)
# Everything the labeler writes to mined_prs. Never features, never mined_at (when the row's features were made).
WRITTEN = ("closed_at", "merged_at", *MERGE, *POST_MERGE, "observed_through")


class Invalid(ValueError):
    """The message breaks the contract: retrying would not help."""


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def ts(s: str | None) -> datetime | None:
    return datetime.fromisoformat(s.replace("Z", "+00:00")) if s else None


def iso(d: datetime) -> str:
    return d.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def columns(s: PrState, now: datetime, st) -> dict:
    """The mined_prs columns for what is known about the PR at `now`."""
    ml = s.merge_labels if s.merge_labels is not None else {}
    out = {"closed_at": s.closed_at, "merged_at": s.merged_at, **{c: ml.get(c) for c in MERGE}}
    if s.merged_at is None:
        # never merged (or reopened): no post-merge outcome to observe, as the miner writes it
        out.update({c: None for c in POST_MERGE})
        out["observed_through"] = None
        return out
    post = miner.labels.outcome_labels(
        {"merged_at": iso(s.merged_at)}, s.days_to_revert, s.days_to_hotfix, None, False,
        (s.ci_required, s.ci_optional, []), now, now, st)
    out.update({c: post[c] for c in POST_MERGE})
    out["observed_through"] = now
    return out


def settled(s: PrState, now: datetime, st) -> bool:
    """Nothing about the PR can change any more: it is open again or closed unmerged, or the lookahead in which
    reverts and hotfixes are searched has passed since its merge."""
    if s.merged_at is None:
        return True
    return now - s.merged_at >= timedelta(days=st.label_lookahead_days)


class Labeler:
    def __init__(self, store, github, now=utcnow, settle_seconds: float = 3600.0, clock=time.monotonic):
        """store: store.Db or a fake. github(tenant_id, repo) -> github.Repo or a fake."""
        self.store, self.github, self.now = store, github, now
        self.st = miner.settings()
        self.settle_seconds, self.clock = settle_seconds, clock
        self._settled_at: dict[str, float] = {}

    # ---- one event --------------------------------------------------------------------------------------------
    def handle(self, ev: dict) -> str:
        """Apply one OutcomeEvent (already checked against the contract). Raises GitHubError or a database error
        when the event should be retried."""
        kind = ev["kind"]
        tenant, repo = ev["tenant_id"], ev["repo"]
        if kind == "pr_closed":
            self.pr_closed(tenant, repo, ev)
        elif kind == "pr_reopened":
            self.pr_reopened(tenant, repo, ev["pr_number"])
        elif kind == "push":
            self.push(tenant, repo, ev["commit_shas"])
        elif kind == "check_suite":
            self.check_suite(tenant, repo, ev["head_sha"])
        else:
            raise Invalid(f"kind {kind!r}")
        if self.clock() - self._settled_at.get(tenant, float("-inf")) >= self.settle_seconds:
            self.settle(tenant)
        return kind

    def pr_closed(self, tenant: str, repo: str, ev: dict) -> None:
        number = ev["pr_number"]
        gh = self.github(tenant, repo)
        pr = gh.pr(number)
        if not pr.get("closed_at"):
            log.info("reopened since; skipped", extra={"tenant_id": tenant, "repo": repo, "pr_number": number})
            return
        events = gh.timeline(number)
        merged = bool(pr.get("merged_at"))
        # an unmerged PR's head CI tells a technical close apart (label_ci_technical), as in mine_repo
        ci_head = None if merged else gh.ci(pr["head"]["sha"], push_only=False)[0]
        ml = miner.merge_labels.build_merge_labels(pr, events, ci_head, self.st, None)

        old = self.store.get(tenant, repo, number)
        s = PrState(tenant, repo, number, title=pr.get("title"), closed_at=ts(pr.get("closed_at")),
                    merged_at=ts(pr.get("merged_at")), merge_labels=ml)
        if merged:
            s.merge_commit_sha = pr.get("merge_commit_sha")
            s.own_commits = gh.pr_commits(number)
            s.changed_files = gh.pr_files(number)
            if old is not None and old.merge_commit_sha == s.merge_commit_sha:
                # the same merge seen again (a redelivery): keep what was found after it
                s.days_to_revert, s.days_to_hotfix = old.days_to_revert, old.days_to_hotfix
                s.ci_required, s.ci_optional = old.ci_required, old.ci_optional
            if s.ci_required is None and s.merge_commit_sha:
                s.ci_required, s.ci_optional = gh.ci(s.merge_commit_sha, push_only=True)
        self.store.put(s)
        self.write(s)

    def pr_reopened(self, tenant: str, repo: str, number: int) -> None:
        old = self.store.get(tenant, repo, number)
        if old is None:
            return                                   # never seen closed: nothing to clear
        s = PrState(tenant, repo, number, title=old.title)
        self.store.put(s)
        self.write(s)

    def push(self, tenant: str, repo: str, shas: list[str]) -> None:
        look = timedelta(days=self.st.label_lookahead_days)
        candidates = self.store.merged_since(tenant, repo, self.now() - look - timedelta(days=1))
        if not candidates:
            return                                   # nothing merged recently: no commit needs reading
        gh = self.github(tenant, repo)
        changed: dict[int, PrState] = {}
        for sha in shas:
            c = gh.commit(sha)
            when = ts(c["committed_at"])
            if when is None:
                continue
            subject = c["message"].split("\n", 1)[0]
            for s in candidates:
                if not (s.merged_at <= when <= s.merged_at + look):
                    continue                         # the miner searches merge .. merge + lookahead
                pr = {"number": s.pr_number, "title": s.title, "merge_commit_sha": s.merge_commit_sha,
                      "merged_at": iso(s.merged_at)}
                d = miner.labels._days(when, s.merged_at)
                if miner.labels.revert_matcher(pr, set(s.own_commits))(sha, c["message"]):
                    if s.days_to_revert is None or d < s.days_to_revert:
                        s.days_to_revert = d
                        changed[s.pr_number] = s
                if miner.labels.hotfix_matcher(pr, s.changed_files, set(s.own_commits))(sha, subject, c["files"]):
                    if s.days_to_hotfix is None or d < s.days_to_hotfix:
                        s.days_to_hotfix = d
                        changed[s.pr_number] = s
        for s in changed.values():
            log.info("outcome found", extra={"tenant_id": tenant, "repo": repo, "pr_number": s.pr_number,
                                             "days_to_revert": s.days_to_revert, "days_to_hotfix": s.days_to_hotfix})
            self.store.put(s)
            self.write(s)

    def check_suite(self, tenant: str, repo: str, sha: str) -> None:
        hits = self.store.by_merge_sha(tenant, repo, sha)
        if not hits:
            return
        req, opt = self.github(tenant, repo).ci(sha, push_only=True)
        for s in hits:
            if (req, opt) == (None, None) and s.ci_required is not None:
                continue                             # an unreadable answer never replaces a verdict
            s.ci_required, s.ci_optional = req, opt
            self.store.put(s)
            self.write(s)

    # ---- writing and settling ---------------------------------------------------------------------------------
    def write(self, s: PrState) -> bool:
        """Write the PR's columns to mined_prs; mark it settled when nothing can change and the row exists."""
        now = self.now()
        found = self.store.write_mined(s.tenant_id, s.repo, s.pr_number, columns(s, now, self.st))
        done = found and settled(s, now, self.st)
        if done != s.settled:
            s.settled = done
            self.store.put(s)
        if not found:
            log.info("no mined_prs row yet", extra={"tenant_id": s.tenant_id, "repo": s.repo,
                                                    "pr_number": s.pr_number})
        return found

    def settle(self, tenant: str) -> int:
        """Rewrite the tenant's unsettled PRs, so observed_through and the window flags move forward with time
        and a row the pr-miner wrote after the close gets its labels."""
        self._settled_at[tenant] = self.clock()
        n = 0
        for s in self.store.unsettled(tenant):
            self.write(s)
            n += 1
        return n


__all__ = ["Labeler", "Invalid", "GitHubError", "columns", "settled", "WRITTEN"]
