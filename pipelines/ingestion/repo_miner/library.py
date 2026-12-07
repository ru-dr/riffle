"""
library.py: the repo miner as a library, for one OPEN pull request at a time (ADR 0027).

mine_repo() builds its per-repo inputs (author index, CI history, maintainer evidence, the history index) for
a whole run and then mines every PR. A live service mines one PR per webhook and cannot pay that per PR, so
here the caller keeps the inputs and passes them in:

    setup = library.prepare_repo("/data/clones/acme_payments", "acme", "payments", st,
                                 state_dir="/data/state/acme_payments", token=installation_token)
    row = library.mine_open_pr(setup, pr_object, installation_token)   # a mined_dataset row, or None

- The caller owns the clone (clone it, `git fetch` it) and the token (a GitHub App installation token lasts
  an hour, so it is passed per call, never kept in the setup).
- prepare_repo() is cheap to call again after a fetch: it passes the previous setup and reads only what is
  new. The author index is kept in <state_dir>/<owner>_<name>.setup.json (setup_cache.py), the CI history in
  <state_dir>/<owner>_<name>.json, maintainer evidence in <state_dir>/maintainers.json; the history index
  (gitio's numstat cache and features.history.RepoHistory) lives in memory and is extended with the new
  commits instead of being rebuilt.
- The row is made by mine_pr(), the same function batch runs use, so training and serving agree by
  construction. Live rows leave the LLM, Semgrep and OSV off (DISABLED_SOURCES) and SZZ off; the row's
  outcome and label fields are null because the PR is open. The diff is the PR as it stands now (head_sha
  against where it forked from its base), recorded as open_snapshot "exact".
- Batch runs do not use this module and their output does not change.
"""
from __future__ import annotations

import copy
import os
from dataclasses import dataclass, field
from datetime import datetime, timezone

import config
import gitio
import maintainers
import mine_repo as mr
import setup_cache
from features import history, llm_flags, merge_signals, repo_local
from github_api import GitHubAPI

# sources a live row leaves off by default; their columns are null (contracts/pr_features.schema.json
# disabled_sources). "llm" and "osv" send data out of the installation, so they run only for an account that
# opted in (`enrich`); Semgrep never runs live.
DISABLED_SOURCES = ("llm", "semgrep", "osv")
ENRICHMENT_SOURCES = ("llm", "osv")


def disabled_sources(enrich=()) -> list[str]:
    return [s for s in DISABLED_SOURCES if s not in enrich]


class HeadUnavailable(LookupError):
    """The PR's head commit is not in the clone and could not be fetched: nothing can be mined (retry later)."""


@dataclass
class RepoSetup:
    """Per-repo inputs of mine_pr(), kept by the caller between PRs (no token in here)."""
    repo: str
    owner: str
    name: str
    settings: config.Settings
    state_dir: str
    default_branch: str
    merged_prs: list[dict]
    author_pr_times: dict
    ci_map: dict
    evidence: maintainers.Evidence | None          # None: no timelines read, so author_confirmed_maintainer is null
    ref_tips: dict[str, str] = field(default_factory=dict)

    @property
    def repo_key(self) -> str:
        return f"{self.owner}/{self.name}"


def live_settings(settings: config.Settings | None = None, enrich=()) -> config.Settings:
    """A copy of `settings` with what a live row leaves off: LLM and OSV (deps/CVE) unless in `enrich`, Semgrep,
    SZZ, snapshot capture and the merge-outcome labels (the PR is open). Review history only feeds the repo-wide
    columns of later PRs, which live rows get from the backfill's history file, so it is off too. Everything
    else (complexity, CI history, declared labels, the LLM scope and skip rules) stays as the caller set it."""
    st = copy.deepcopy(settings) if settings is not None else config.Settings()
    st.enable_llm = st.enable_llm and "llm" in enrich
    st.enable_semgrep = False
    st.enable_deps_cve = st.enable_deps_cve and "osv" in enrich
    st.enable_szz = False
    st.enable_snapshots = False
    st.enable_merge_outcome = False
    st.enable_review_history = False
    return st


def _with_token(st: config.Settings, token: str | None) -> config.Settings:
    st = copy.copy(st)
    st.github_token = token
    st.github_tokens = ()
    return st


def _api(owner: str, name: str, st: config.Settings, token: str | None):
    if not token or not st.enable_github_api:
        return None
    return GitHubAPI(owner, name, _with_token(st, token))


def _refresh_history(repo: str, previous: RepoSetup | None) -> dict[str, str]:
    """Load the repo-wide history index, or extend the one in memory with the commits fetched since
    `previous` was prepared. Returns the ref tips it now covers."""
    tips = gitio.ref_tips(repo)
    if previous is not None and previous.ref_tips and gitio.numstat_cache_loaded(repo):
        if previous.ref_tips != tips:
            gitio.extend_numstat_cache(repo, previous.ref_tips)
            history.forget_repo_history(repo)          # rebuilt from the (extended) cache: in-memory, no git log
    else:
        gitio.forget_numstat_cache(repo)               # a cache of an older clone state would miss new commits
        history.forget_repo_history(repo)
    gitio._numstat_cache(repo)
    history.repo_history(repo)
    return tips


def prepare_repo(repo_path: str, owner: str, name: str, settings: config.Settings | None = None,
                 state_dir: str | None = None, token: str | None = None,
                 merged_prs: list[dict] | None = None, previous: RepoSetup | None = None) -> RepoSetup:
    """Build (or refresh, given `previous`) the per-repo inputs for mine_open_pr().

    repo_path   a clone with full history, kept up to date by the caller
    state_dir   where the saved inputs live (default: settings.ci_cache_dir)
    token       used here only for the CI-history store; optional (without it CI-history columns are null)
    merged_prs  the repo's merged PRs (API PR objects), for the author's merged-PR count; default: found
                from the clone's commit messages (pr_discovery "git", offline)
    """
    st = live_settings(settings)
    state_dir = state_dir or st.ci_cache_dir
    os.makedirs(state_dir, exist_ok=True)
    st.ci_cache_dir = state_dir
    repo = repo_path
    default_branch = gitio.default_branch(repo)
    mr.configure_repo_blame(repo, st)

    if merged_prs is None:
        disc = copy.copy(st)
        disc.min_age_days = 0
        disc.max_prs = None
        merged_prs = mr._discover_prs_git(repo, owner, name, None, disc, default_branch)
    merged_prs = [p for p in merged_prs if p.get("merged_at")]
    author_pr_times = mr.author_index(setup_cache.path_for(state_dir, owner, name), repo, merged_prs, None)

    evidence = None
    if os.path.isfile(os.path.join(state_dir, maintainers.FILE)):
        evidence = maintainers.Evidence.load(state_dir)

    ci_map = mr.ci_history_map(_api(owner, name, st, token), st, owner, name, merged_prs)
    tips = _refresh_history(repo, previous)
    return RepoSetup(repo=repo, owner=owner, name=name, settings=st, state_dir=state_dir,
                     default_branch=default_branch, merged_prs=merged_prs, author_pr_times=author_pr_times,
                     ci_map=ci_map, evidence=evidence, ref_tips=tips)


def fetch_pr(setup: RepoSetup, number: int, token: str) -> dict | None:
    """The PR object from the single-PR endpoint, or None when it cannot be read."""
    api = _api(setup.owner, setup.name, setup.settings, token)
    return api.fetch_pr(number) if api is not None else None


def _prepare_open(repo: str, pr: dict, default_branch: str) -> dict:
    """A copy of an open PR made ready for mine_pr(): its head fetched into the clone (no local ref), its diff
    base set to where it forked from its base, and its current state recorded as the snapshot the features
    use. Raises HeadUnavailable when the head cannot be had."""
    pr = copy.deepcopy(pr)
    head = (pr.get("head") or {}).get("sha")
    if not head:
        raise HeadUnavailable(f"PR #{pr.get('number')} has no head sha")
    if not gitio.existing_commits(repo, [head]) and pr.get("number") is not None:
        gitio.fetch_pr_heads(repo, [pr["number"]])
        if not gitio.existing_commits(repo, [head]):
            gitio.fetch_shas(repo, [head])
    if not gitio.existing_commits(repo, [head]):
        raise HeadUnavailable(f"PR #{pr.get('number')}: head {head[:12]} is not in the clone")
    api_base = (pr.get("base") or {}).get("sha")
    if api_base and not gitio.rev_parse_safe(repo, f"{api_base}^{{commit}}"):
        gitio.fetch_shas(repo, [api_base])
    if not api_base or not gitio.rev_parse_safe(repo, f"{api_base}^{{commit}}"):
        api_base = default_branch
    try:
        fork = gitio.merge_base(repo, api_base, head)
    except gitio.GitError as e:
        raise HeadUnavailable(f"PR #{pr.get('number')}: no fork point with {api_base}") from e
    pr["_unmerged"] = True                 # no merge commit; post-merge columns null (mine_pr)
    pr["_stale_open"] = True               # still open: concurrency treats it as open until now
    pr["_git_base"] = fork
    pr["merge_commit_sha"] = None          # GitHub's test merge, not in the clone
    pr["_open"] = {"base": fork, "head": head, "kind": "exact",
                   "behind": gitio.count_before(repo, fork, api_base, datetime.now(timezone.utc))}
    return pr


def mine_open_pr(setup: RepoSetup, pr: dict, token: str | None,
                 settings: config.Settings | None = None,
                 open_prs: list[dict] | None = None,
                 history_rows: list[dict] | None = None,
                 history_with_unmerged: bool = True,
                 enrich=(), report: dict | None = None) -> dict | None:
    """The contracts/mined_dataset.schema.json row of one OPEN PR at its current head, or None when it has no
    diff. `pr` is the API PR object (fetch_pr); `token` (an installation token) is used for the PR's timeline
    and the author's account age, and may be None (those columns are then null). `open_prs` are the repo's
    other open PRs, for the concurrency columns; None leaves them null (unknown, not zero).

    The repo-wide columns (features.merge_signals.COLUMNS and features.repo_local.COLUMNS: merge rates,
    similar past PRs, release position) come from the repo's earlier PRs. `history_rows` are those PRs' rows
    as a batch run keeps them in its checkpoint (<out>.partial.jsonl, mine_repo.read_checkpoint), WITH their
    sidecars; the columns are then computed by the batch code, point-in-time at this PR's open. Without them
    they are null. `history_with_unmerged` says whether those rows include closed-unmerged PRs (batch runs with
    merge-outcome mining); when False the merge rates stay null, as in batch.

    `enrich` ("llm", "osv") turns those sources on for an account that opted in, with batch's scope and skip
    rules; it needs `settings` (setup.settings has them off). A failed LLM call never stops anything: its columns stay null, and report["llm_status"] says "fail"
    (else off, skipped, empty or ok), so the scorer can use a model that does not read them.

    Raises HeadUnavailable when the head cannot be fetched, and gitio.GitError on a git failure."""
    st = live_settings(settings, enrich) if settings is not None else setup.settings
    st.ci_cache_dir = setup.state_dir
    repo = setup.repo
    target = _prepare_open(repo, pr, setup.default_branch)
    mr.mark_maintainers([target], setup.evidence)

    concurrency = None
    if open_prs is not None:
        others = []
        for o in open_prs:
            if o.get("number") == target.get("number"):
                continue
            try:
                others.append(_prepare_open(repo, o, setup.default_branch))
            except (HeadUnavailable, gitio.GitError):
                continue               # a PR we cannot see does not count; the count is then a lower bound
        concurrency = mr._build_concurrency(repo, [target] + others, None, st.workers)

    api = _api(setup.owner, setup.name, st, token)
    now = datetime.now(timezone.utc)
    row = mr.mine_pr(repo, target, api, setup.default_branch, now, st,
                     author_pr_times=setup.author_pr_times, concurrency=concurrency, ci_map=setup.ci_map,
                     szz_shas=None, obs_cutoff=now, base_resolver=None, repo_name=setup.repo_key)
    if row is None:
        return None
    fetched = row.pop("__llm__", None) or {"status": "off"}
    row.update(llm_flags.resolve(fetched, st))          # "fail" resolves to nulls, as "off" does
    if fetched.get("model"):
        row["llm_model"] = fetched["model"]             # the model that answered this row, as in batch
    if report is not None:
        report["llm_status"] = fetched.get("status", "off")
    row.pop(mr.CAPTURE, None)
    if history_rows is not None:
        _repo_wide(repo, row, history_rows, st, history_with_unmerged)
    else:
        for col in (*merge_signals.COLUMNS, *repo_local.COLUMNS):
            row.setdefault(col, None)          # not computed: unknown, never zero
    # the PR's open time is not an outcome; batch rows carry it with merge-outcome mining on
    row["created_at"] = target.get("created_at")
    return mr.finish_row(row)


def _repo_wide(repo: str, row: dict, history_rows: list[dict], st: config.Settings, with_unmerged: bool) -> None:
    """Fill the repo-wide columns of `row` with the batch code, from the earlier rows' sidecars."""
    num = row.get("pr_number")
    rows = [dict(h) for h in history_rows
            if h.get("pr_number") != num and (h.get(repo_local.SIDECAR) or h.get(merge_signals.SIDECAR))]
    rows.append(row)
    repo_local.compute_repo(rows, repo_local.release_tags(repo, st), st)
    merge_signals.compute_repo(rows, st, with_unmerged=with_unmerged)
