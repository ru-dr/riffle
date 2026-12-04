"""
labels.py — the training targets (not inference features).

For each merged PR the miner records WHEN each outcome happened, not just
whether it happened inside a fixed window:
  - days_to_revert:   days from merge to the first revert of this PR
  - days_to_hotfix:   days from merge to the first hotfix/rollback commit
                      touching the same files
  - days_to_szz_fix:  days from merge to the earliest later fix commit that
                      repaired a line this PR introduced (SZZ, needs --szz),
                      bounded by szz_maturity_days
Revert and hotfix are searched up to `label_lookahead_days` (90, the contract's
max window). A null delay means "not observed by the observation cutoff".

Booleans are kept for convenience, using the default windows:
  label_revert = days_to_revert <= revert_window_days (30)
  label_hotfix = days_to_hotfix <= hotfix_window_days (7)
  label_szz_bug = any later fix found (within maturity window)
  label_ci_fail = required CI failed on the merge commit — TRI-STATE:
                  True (failed) / False (passed) / None (no CI verdict observed).
                  None is NOT a pass; use `ci_observed` to filter.
  label_bad = revert | ci_fail(observed True) | hotfix
Observability columns let training drop or downweight immature / unobserved rows:
  ci_observed            — a required-CI verdict existed on the merge commit
  revert_window_closed   — the 30d revert window had fully elapsed by the cutoff
  hotfix_window_closed   — the 7d hotfix window had fully elapsed by the cutoff
  label_bad_observed     — every constituent of label_bad was fully observed
  observed_through       — the cutoff up to which outcomes could be seen
Each row also carries `mined_at`. Any other window is a training-time comparison
on the days_to_* columns.
"""
from __future__ import annotations

import functools
import hashlib
import json
import os
import re
import sys
import time
from concurrent.futures import FIRST_COMPLETED, ProcessPoolExecutor, wait
from datetime import datetime, timedelta, timezone

import config
import gitio


# build_labels' outcome columns other than mined_at / observed_through: null on
# rows for PRs that never merged (there is no post-merge outcome to observe)
POST_MERGE_COLUMNS = (
    "days_to_revert", "days_to_hotfix", "days_to_szz_fix",
    "label_revert", "label_ci_fail", "label_ci_fail_optional", "label_hotfix",
    "label_szz_bug", "szz_window_closed", "label_bad",
    "ci_observed", "revert_window_closed", "hotfix_window_closed", "label_bad_observed",
    "ci_fail_flaky_only",
)


def _parse_ts(s: str) -> datetime:
    return datetime.fromisoformat(s.replace("Z", "+00:00"))


def _epoch_ts(ct: str) -> datetime:
    return datetime.fromtimestamp(int(ct), tz=timezone.utc)


def _days(later: datetime, earlier: datetime) -> float:
    return round((later - earlier).total_seconds() / 86400.0, 2)


def _lookahead(st: config.Settings) -> int:
    return getattr(st, "label_lookahead_days", 90)


@functools.lru_cache(maxsize=64)
def _default_tip(repo: str) -> str | None:
    """The default branch's name when it resolves in this clone, else None."""
    try:
        branch = gitio.default_branch(repo)
        return branch if gitio.rev_parse_safe(repo, branch) else None
    except gitio.GitError:
        return None


def _search_revs(repo: str, rev: str | None) -> list[str]:
    """What to search for later commits: `rev` if given, else the default
    branch's history (a revert or hotfix that never reached it did not land),
    else every ref when the clone has no resolvable default branch."""
    rev = rev or _default_tip(repo)
    return [rev] if rev else ["--all"]


_OWN_PR_RE = re.compile(r"\(#(\d+)\)\s*$")


def revert_matcher(pr: dict, own_commits: set[str] | None = None):
    """
    The test revert_delay applies to each later commit, as a function of
    (sha, message) -> bool, so a caller that sees commits another way (the
    outcome labeler reads them as the GitHub App after a push) decides exactly
    as the miner does.

    Matching is STRICT: the revert must reference the merge commit's SHA, cite
    this PR's number as a squash-merge revert does (`fix: revert "x (#N)"`) or as
    GitHub's revert button does (`Reverts owner/repo#N`), or quote this PR's
    exact title in the canonical `Revert "<title>"` form. A `#N` elsewhere in a
    message (a "see #N", a "fixes #N") is not a citation.

    own_commits: the PR's own commits (commits_in_range) and its merge commit.
    They are never its revert, so a PR whose own message looks like a revert,
    or whose merge lands at the merge instant, is not counted as reverted by
    itself. A candidate whose own PR number (`(#M)`) is not later than this PR's
    cannot be undoing it either.
    """
    merge_sha = pr.get("merge_commit_sha") or ""
    skip = set(own_commits or ()) | {merge_sha}
    short = merge_sha[:7]
    title = (pr.get("title") or "").strip().lower()
    number = pr.get("number")
    # a revert merges after the PR it undoes, so its own PR number is always
    # higher: a `#N` in its subject can only point at an earlier PR
    num_re = re.compile(rf"(?<![\w/])#{number}(?!\d)") if number else None
    reverts_re = (re.compile(rf"(?im)^\s*reverts?\s+(?:[\w.-]+/[\w.-]+)?#{number}(?!\d)")
                  if number else None)

    def matches(sha: str, msg: str) -> bool:
        if sha in skip or not config.is_revert_text(msg):
            return False
        subject = msg.split("\n", 1)[0]
        m = msg.lower()
        by_sha = bool(merge_sha) and (short in msg or merge_sha in msg)
        by_ref = ((num_re is not None and num_re.search(subject) is not None)
                  or (reverts_re is not None and reverts_re.search(msg) is not None)
                  or bool(title and f'revert "{title}"' in m))
        if not (by_sha or by_ref):
            return False
        own = _OWN_PR_RE.search(subject)
        if not by_sha and number and own and int(own.group(1)) <= int(number):
            return False                      # that PR is not later than this one
        return True

    return matches


def revert_delay(repo: str, pr: dict, st: config.Settings,
                 own_commits: set[str] | None = None,
                 rev: str | None = None) -> float | None:
    """
    Days from merge to the first commit that reverts this PR (or None), by
    revert_matcher's rules.

    rev: the history searched (default: the default branch; see _search_revs).
    """
    merge_sha = pr.get("merge_commit_sha")
    if not merge_sha:
        return None
    merged_at = _parse_ts(pr["merged_at"])
    until = merged_at + timedelta(days=_lookahead(st))
    out = gitio._run(
        repo, "log", *_search_revs(repo, rev), f"--since={merged_at.isoformat()}",
        f"--until={until.isoformat()}", "--pretty=%H%x1f%ct%x1f%s%n%b%x1e",
        check=False,
    )
    matches = revert_matcher(pr, own_commits)
    best = None
    for rec in out.split("\x1e"):
        parts = rec.strip("\n").split("\x1f", 2)
        if len(parts) < 3:
            continue
        sha, ct, msg = parts
        if not matches(sha, msg):
            continue
        try:
            when = _epoch_ts(ct)
        except (ValueError, OSError, OverflowError):
            continue
        d = _days(when, merged_at)
        if d >= 0 and (best is None or d < best):
            best = d
    return best


# shared files that co-change in nearly every PR — a shared hit on one of these
# is not evidence that a later hotfix targeted THIS PR's change
def _significant_shared(files: set[str]) -> set[str]:
    out = set()
    for f in files:
        pf = config.path_flags(f)
        if pf["is_generated"] or pf["is_doc"] or pf["touches_lockfile"]:
            continue
        out.add(f)
    return out


def hotfix_matcher(pr: dict, changed: list[str], own_commits: set[str] | None = None):
    """
    The test hotfix_delay applies to each later commit, as a function of
    (sha, subject, files the commit changed) -> bool; see revert_matcher.
    `files` may be a list or a function returning one, called only for a
    hotfix subject.

    A hotfix/rollback subject, and at least one *significant* shared file (not
    just CHANGELOG, a doc, or a lockfile), so a hotfix that merely bumps the
    changelog or a lockfile doesn't get pinned to every PR that touched those
    too. The PR's own commits and merge commit (own_commits, plus
    pr["merge_commit_sha"]) are never its hotfix: a "fix:" PR must not be the
    hotfix of itself.
    """
    skip = set(own_commits or ())
    if pr.get("merge_commit_sha"):
        skip.add(pr["merge_commit_sha"])
    changed_set = set(changed)

    def matches(sha: str, subject: str, files) -> bool:
        if sha in skip or not config.is_hotfix_text(subject):
            return False
        shared = changed_set & set(files() if callable(files) else files)
        return bool(shared and _significant_shared(shared))

    return matches


def hotfix_delay(repo: str, pr: dict, changed: list[str],
                 st: config.Settings, own_commits: set[str] | None = None,
                 rev: str | None = None) -> float | None:
    """
    Days from merge to the first hotfix/rollback commit touching the same files,
    by hotfix_matcher's rules. rev as in revert_delay.
    """
    merged_at = _parse_ts(pr["merged_at"])
    until = merged_at + timedelta(days=_lookahead(st))
    out = gitio._run(
        repo, "log", *_search_revs(repo, rev), f"--since={merged_at.isoformat()}",
        f"--until={until.isoformat()}", "--pretty=%H%x1f%ct%x1f%s", check=False,
    )
    matches = hotfix_matcher(pr, changed, own_commits)
    best = None
    for rec in out.splitlines():
        parts = rec.split("\x1f", 2)
        if len(parts) < 3:
            continue
        sha, ct, subj = parts
        if not matches(sha, subj, lambda sha=sha: gitio.changed_files_of_commit(repo, sha)):
            continue
        try:
            when = _epoch_ts(ct)
        except (ValueError, OSError, OverflowError):
            continue
        d = _days(when, merged_at)
        if d >= 0 and (best is None or d < best):
            best = d
    return best


def ci_fail_labels(api, pr: dict) -> tuple[str | None, str | None, list[dict]]:
    """(required_conclusion, optional_conclusion) for the merge commit's CI, each
    'failure' | 'success' | None. None means no verdict was observed (no CI on
    push, retention expired, unreadable) — it is NOT a pass. 'required' is the
    gating build/test; 'optional' is auxiliary checks (CodeQL, coverage, etc.).
    Only an observed required 'failure' should feed label_bad."""
    if api is None:
        return (None, None, [])
    merge_sha = pr.get("merge_commit_sha")
    if not merge_sha:
        return (None, None, [])
    # the merge commit's CI is its push-triggered workflows; issue/schedule/comment workflows
    # that happened to run against it are not (see GitHubAPI.check_conclusion)
    c = api.check_conclusion(merge_sha, events=("push",))
    return (c.get("required"), c.get("optional"), c.get("checks") or [])


CI_SIDECAR = "__ci__"
# per (fix commit, path) blame results kept next to the SZZ cache, across runs
BLAME_STORE_SUFFIX = ".blames.jsonl"
_CI_FAIL = {"failure", "timed_out", "startup_failure", "action_required"}


def szz_window(prs: list[dict], st: config.Settings) -> tuple[datetime | None, datetime | None]:
    """The only fix-commit dates szz_delay can count for these PRs: from the
    oldest merge to the newest merge + szz_maturity_days. A fix before a PR's
    merge or past the cap never counts, so blaming fix commits outside this
    window can't change any label."""
    merged = [_parse_ts(p["merged_at"]) for p in prs if p.get("merged_at")]
    if not merged:
        return (None, None)
    cap = getattr(st, "szz_maturity_days", 90)
    return (min(merged), max(merged) + timedelta(days=cap) if cap else None)


def _window_covers(have, want) -> bool:
    """Does a cached index built for window `have` contain window `want`?
    None bounds are open ends."""
    (h0, h1), (w0, w1) = have, want
    return ((h0 is None or (w0 is not None and h0 <= w0))
            and (h1 is None or (w1 is not None and w1 <= h1)))


SZZ_VERSION = 3       # bump when the index for the same inputs would change


def szz_relevant_paths(repo: str, commits: set[str]) -> set[str]:
    """Every path whose blame could name one of `commits`: the paths those
    commits touched, plus every later name of those files (renames followed
    forward, transitively). Blame without -C never leaves a file's own rename
    history, so a fix line outside these paths can't be blamed on them."""
    cache = gitio._numstat_cache(repo)
    paths = {p for sha in commits if sha in cache for _a, _d, p in cache[sha][1]}
    forward: dict[str, set[str]] = {}
    for old, new in gitio.rename_pairs(repo):
        forward.setdefault(old, set()).add(new)
    todo = list(paths)
    while todo:
        for new in forward.get(todo.pop(), ()):
            if new not in paths:
                paths.add(new)
                todo.append(new)
    return paths


def szz_fingerprint(repo: str, relevant: set[str] | None = None) -> dict:
    """What an SZZ index depends on besides its window: the algorithm version,
    the history it read (HEAD), and the blame settings (flags and the
    ignore-revs file's content). A cache or checkpoint made under a different
    fingerprint is not reused."""
    flags, ignore = gitio.blame_settings()
    digest = None
    if ignore and os.path.isfile(ignore):
        with open(ignore, "rb") as fh:
            digest = hashlib.sha256(fh.read()).hexdigest()
    rel = (hashlib.sha256("\n".join(sorted(relevant)).encode()).hexdigest()
           if relevant is not None else None)
    return {"version": SZZ_VERSION, "head": gitio.rev_parse_safe(repo, "HEAD"),
            "blame_flags": list(flags), "ignore_revs": digest, "relevant": rel}


def _usable_cache(cache_path: str, window, fp: dict) -> dict | None:
    """The cached index if it was built under `fp` and covers `window`."""
    try:
        with open(cache_path, encoding="utf-8") as fh:
            data = json.load(fh)
        if not (isinstance(data, dict) and data.get("fingerprint") == fp):
            return None
        have = tuple(_parse_ts(x) if x else None for x in data["window"])
    except (OSError, json.JSONDecodeError, KeyError, TypeError, ValueError):
        return None
    if not _window_covers(have, window):
        return None
    return {k: [tuple(x) for x in v] for k, v in data["index"].items()}


def szz_cache_covers(cache_path: str, window, repo: str | None = None,
                     relevant: set[str] | None = None) -> bool:
    """True if build_szz_index will answer from this cache file."""
    fp = szz_fingerprint(repo, relevant) if repo else None
    if fp is None:
        try:
            with open(cache_path, encoding="utf-8") as fh:
                fp = json.load(fh).get("fingerprint")
        except (OSError, json.JSONDecodeError, AttributeError):
            return False
    return _usable_cache(cache_path, window, fp) is not None


def _szz_worker_init(flags, ignore_revs) -> None:
    """SZZ blame worker setup. Workers ignore SIGINT: a Stop reaches the main
    process, which shuts the pool down, so workers don't each print a
    KeyboardInterrupt traceback."""
    import signal
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    gitio.set_blame_settings(flags, ignore_revs)


class _StoppablePool(ProcessPoolExecutor):
    """On an exception (a Stop is KeyboardInterrupt) the plain `with` waits for every queued
    blame, minutes when blames time out and the reason a Stop looked ignored. This one drops the
    queue and kills the workers instead."""

    def __exit__(self, exc_type, exc, tb):
        if exc_type is not None:
            _abort_pool(self)
            return False
        return super().__exit__(exc_type, exc, tb)


def _abort_pool(pool) -> None:
    """Stop a ProcessPoolExecutor now: cancel queued work and terminate the workers, whose
    in-flight git blame is killed with them. Their results are not wanted."""
    if pool is None:
        return
    procs = list((getattr(pool, "_processes", None) or {}).values())
    try:
        pool.shutdown(wait=False, cancel_futures=True)
    except Exception:
        pass
    for p in procs:
        try:
            p.terminate()
        except Exception:
            pass
    for p in procs:
        try:
            p.join(timeout=5)
        except Exception:
            pass


def build_szz_index(repo: str, st: config.Settings,
                    cache_path: str | None = None,
                    on_progress=None,
                    window: tuple[datetime | None, datetime | None] = (None, None),
                    relevant: set[str] | None = None) -> dict:
    """
    SZZ fix-tracing: {bug_introducing_sha: [(fix_sha, fix_time_iso), ...]}.
    For every fix commit, blame the lines it modifies at the fix's parent to
    find the commit that last touched them — that commit is bug-introducing.
    Keeping the fix sha and time lets the label (a) exclude fixes made inside
    the same PR and (b) record how long after merge the fix came. Cached per
    repo. Each fix commit blames only its changed lines (-L), fix commits run
    in a process pool (st.workers), and finished ones are checkpointed to
    <cache>.partial.jsonl so a crash resumes. on_progress(done, total), if
    given, is called as fix commits finish (for the TUI). Blame honors the run's
    configure_blame() flags (-w/-M and optional ignore-revs), so formatting
    sweeps and moves are less likely to be mis-blamed as bug-introducing.
    Noisy by nature (~0.6 precision) — an additional, softer label.

    LIMITATION (unchanged): only deleted/modified lines are blamed, so a fix
    that ONLY adds lines (e.g. a missing null-check) traces to nothing. This is
    an inherent SZZ blind spot, documented for the label-coverage analysis.

    relevant (commits; see szz_relevant_paths): when given, only files whose
    history those commits touched are blamed. The index then holds every entry
    for those commits exactly as a full build would, and may lack entries for
    other commits, which no label reads. szz_delay only asks about the mined
    PRs' commits, so passing them changes no label.

    window (see szz_window): only fix commits dated inside it are blamed. The
    labels come out identical (szz_delay can't count a fix outside it) for a
    fraction of the blame work, since a mined PR set spans months, not the
    repo's whole history. The cache records its window and is reused only when
    it covers the one asked for; a cache from before windows covers everything.
    """
    def _iso(d):
        return d.isoformat() if d else None

    fp = szz_fingerprint(repo, relevant)
    if cache_path and os.path.isfile(cache_path):
        cached = _usable_cache(cache_path, window, fp)
        if cached is not None:
            return cached
    since, until = window
    relevant_paths = szz_relevant_paths(repo, relevant) if relevant is not None else None

    # fix commits in log order, as (sha, parent, fix_time, paths)
    if on_progress:
        on_progress(0, 0)                       # 0/0 = still scanning history
    tasks = []
    for c, rows in gitio.head_commits_with_files(repo):
        if not c.parents or not config.is_fix_text(c.subject):
            continue
        if (since and c.committed < since) or (until and c.committed > until):
            continue                          # outside the window: can't count
        fix_time = c.committed.astimezone(timezone.utc).isoformat()
        paths = [p for _a, _d, p in rows]
        if relevant_paths is not None:
            paths = [p for p in paths if p in relevant_paths]
            if not paths:
                continue                      # no line here can blame to a relevant commit
        tasks.append((c.sha, c.parents[0], fix_time, paths))

    # Crash-safe blame store: each (fix commit, path) result is appended to
    # <cache>.blames.jsonl as it finishes, and a re-run blames only the pairs
    # it doesn't have. A blame result depends only on the history and the
    # blame settings, so the checkpoint's fingerprint leaves out the window and
    # the relevant set: a resume whose PR selection or window moved still
    # reuses every pair it can.
    ckpt = (cache_path + BLAME_STORE_SUFFIX) if cache_path else None
    if cache_path and os.path.isfile(cache_path + ".partial.jsonl"):
        os.remove(cache_path + ".partial.jsonl")   # pre-5.1 per-commit checkpoint
    ck_fp = dict(szz_fingerprint(repo, None), checkpoint="per-path")
    pairs: dict[tuple[str, str], list[str]] = {}
    if ckpt and os.path.isfile(ckpt):
        # first line is the fingerprint the results were made under; a
        # checkpoint from other blame settings or history starts over
        try:
            with open(ckpt, encoding="utf-8") as fh:
                first = fh.readline()
                try:
                    ok = json.loads(first).get("fingerprint") == ck_fp
                except (json.JSONDecodeError, AttributeError):
                    ok = False
                for line in (fh if ok else ()):
                    try:
                        rec = json.loads(line)
                        for path, bugs in rec["paths"].items():
                            pairs[(rec["sha"], path)] = bugs
                    except (json.JSONDecodeError, KeyError, TypeError, AttributeError):
                        continue              # torn last line from a crash
            if not ok:
                os.remove(ckpt)
        except OSError:
            pass

    todo = []
    for sha_, parent_, t_, paths_ in tasks:
        missing = [p for p in paths_ if (sha_, p) not in pairs]
        if missing:
            todo.append((sha_, parent_, t_, missing))
    done: dict[str, list[str]] = {}            # fix commits fully known, for progress
    for sha_, _p, _t, paths_ in tasks:
        if all((sha_, p) in pairs for p in paths_):
            done[sha_] = []
    if on_progress:
        on_progress(len(done), len(tasks))
    if todo:
        print(f"[szz] {len(tasks)} fix commits ({len(done)} checkpointed), "
              f"blaming {len(todo)} with {max(1, min(st.workers, len(todo)))} workers...",
              file=sys.stderr, flush=True)
        t0 = time.time()
        blame_calls = blame_fails = 0
        log_every = max(1, len(todo) // 100)        # a log line per 1%
        emit_every = max(1, len(todo) // 1000)      # a TUI update per 0.1%
        ck = None
        if ckpt:
            os.makedirs(os.path.dirname(ckpt) or ".", exist_ok=True)
            fresh = not os.path.isfile(ckpt)
            ck = open(ckpt, "a", encoding="utf-8")
            if fresh:
                ck.write(json.dumps({"fingerprint": ck_fp}) + "\n")
                ck.flush()
        try:
            workers = max(1, min(st.workers, len(todo)))
            with _StoppablePool(
                    max_workers=workers, initializer=_szz_worker_init,
                    initargs=gitio.blame_settings()) as pool:
                # a bounded number of tasks in flight, topped up as they finish,
                # instead of one future per fix commit up front
                feed = iter(todo)
                pending: set = set()

                def _top_up():
                    for sha_, parent_, _t, paths_ in feed:
                        pending.add(pool.submit(_szz_fix_bugs, repo, sha_, parent_, paths_))
                        if len(pending) >= workers * 4:
                            return

                def _finished():
                    while pending:
                        # a timeout, so a Stop is seen: on Windows an untimed wait() cannot be
                        # interrupted by ctrl+c / CTRL_BREAK until a task finishes
                        ready, _ = wait(pending, timeout=1.0, return_when=FIRST_COMPLETED)
                        if not ready:
                            continue
                        for f in ready:
                            pending.discard(f)
                        _top_up()
                        yield from ready

                _top_up()
                for n, fut in enumerate(_finished(), 1):
                    sha, by_path, b_calls, b_fails = fut.result()
                    blame_calls += b_calls
                    blame_fails += b_fails
                    for path, bugs in by_path.items():
                        pairs[(sha, path)] = bugs
                    done[sha] = []
                    if ck:
                        ck.write(json.dumps({"sha": sha, "paths": by_path}) + "\n")
                        ck.flush()
                    if on_progress and (n % emit_every == 0 or n == len(todo)):
                        on_progress(len(done), len(tasks))
                    if n % log_every == 0 or n == len(todo):
                        el = time.time() - t0
                        eta = el / n * (len(todo) - n)
                        print(f"[szz] {len(done)}/{len(tasks)} fix commits blamed "
                              f"({100 * len(done) // len(tasks)}%, "
                              f"{n / el if el else 0:.1f}/s, ETA {eta / 60:.0f}m)",
                              file=sys.stderr, flush=True)
        finally:
            if ck:
                ck.close()
        if blame_fails:
            print(f"[szz] WARNING: {blame_fails} of {blame_calls} blames failed "
                  f"({100 * blame_fails // max(1, blame_calls)}%); those fixes trace to "
                  f"nothing, so SZZ labels for this repo are undercounted",
                  file=sys.stderr, flush=True)

    # Assemble in log order so the index (keys and list order) is exactly what
    # the serial loop produced, however the workers finished.
    index: dict = {}
    for sha, _parent, fix_time, paths in tasks:
        by_path = {p: pairs.get((sha, p), []) for p in paths}
        for bug in _fix_bugs_in_order(by_path, paths):
            fixes = index.setdefault(bug, [])
            if (sha, fix_time) not in fixes:
                fixes.append((sha, fix_time))

    if len(tasks) >= 100 and not index:
        print(f"[szz] WARNING: {len(tasks)} fix commits traced to 0 bug-introducing "
              f"commits; that almost always means blame is failing, not a clean repo",
              file=sys.stderr, flush=True)

    if cache_path:
        try:
            os.makedirs(os.path.dirname(cache_path) or ".", exist_ok=True)
            tmp = cache_path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump({"fingerprint": fp, "window": [_iso(since), _iso(until)],
                           "index": index}, fh)
            os.replace(tmp, cache_path)
            # the blame store stays: a later run on the same history (another
            # window, a shifted PR selection) reuses every pair it has
        except OSError:
            pass
    return index


def _szz_fix_bugs(repo: str, sha: str, parent: str,
                  paths: list[str]) -> tuple[str, dict[str, list[str]], int, int]:
    """One fix commit's bug-introducing commits per path, each in line order.
    Runs in a worker process: blames only the lines the fix deletes or
    modifies, at the fix's parent. Per path, so a checkpoint can keep each
    (fix commit, path) result whatever later runs ask for. Also returns how
    many blames ran and failed, so the parent can warn instead of failing
    silently. A path whose blame failed is left out of the result: an empty
    list would be stored as "no bug-introducing commit" and never retried."""
    before = gitio.blame_stats()
    by_path: dict[str, list[str]] = {}
    old_by_path = gitio.deleted_or_modified_lines_many(repo, parent, sha, paths)
    renames = gitio.rename_map(repo, parent, sha)       # {new path: name at the parent}
    for path in paths:
        old_lines = old_by_path[path]
        base_path = renames.get(path) or path           # the parent only knows the old name
        bugs: list[str] = []
        if old_lines:
            blame = gitio.blame_lines(repo, parent, base_path, old_lines)
            if not blame and gitio.blame_failed():
                continue      # unobserved: not stored, so a later run blames this path again
            for ln in old_lines:
                bl = blame.get(ln)
                if bl and bl.orig_commit and bl.orig_commit not in bugs:
                    bugs.append(bl.orig_commit)
        by_path[path] = bugs
    after = gitio.blame_stats()
    return sha, by_path, after["calls"] - before["calls"], after["fails"] - before["fails"]


def _fix_bugs_in_order(by_path: dict[str, list[str]], paths: list[str]) -> list[str]:
    """A fix commit's bug-introducing commits in first-seen order: path order,
    then line order (what one blame pass over `paths` yields)."""
    out: list[str] = []
    for p in paths:
        for b in by_path.get(p, []):
            if b not in out:
                out.append(b)
    return out


def szz_delay(repo: str, pr: dict, base: str, head: str,
              szz_index: dict | None, st: config.Settings) -> float | None:
    """Days from merge to the earliest later fix of a line this PR introduced,
    bounded by szz_maturity_days so older PRs don't accumulate an unbounded
    label rate (which would make the label drift with age). Fixes that are part
    of the PR itself, or dated before the merge, don't count."""
    if not szz_index:
        return None
    pr_commits = gitio.commits_in_range(repo, base, head)
    merged_at = _parse_ts(pr["merged_at"])
    cap = getattr(st, "szz_maturity_days", 90)
    best = None
    for bug in pr_commits & szz_index.keys():
        for fix_sha, fix_iso in szz_index[bug]:
            if fix_sha in pr_commits:
                continue                      # fix inside the same PR
            d = _days(_parse_ts(fix_iso), merged_at)
            if d < 0:
                continue
            if cap and d > cap:
                continue                      # beyond the maturity window
            if best is None or d < best:
                best = d
    return best


def szz_window_closed(pr: dict, obs: datetime, st: config.Settings) -> bool | None:
    """Had szz_maturity_days elapsed between this PR's merge and `obs` (the
    observation cutoff)? Before then a fix that would later have been traced to
    it may not exist yet, so a label_szz_bug of False is immature. None when
    szz_maturity_days is 0 (no cap, so no window to close)."""
    cap = getattr(st, "szz_maturity_days", 90)
    if not cap:
        return None
    return (obs - _parse_ts(pr["merged_at"])).total_seconds() / 86400.0 >= cap


def _within(delay: float | None, window: int) -> bool:
    return delay is not None and delay <= window


def build_labels(repo: str, pr: dict, changed: list[str], api,
                 snapshot: datetime, st: config.Settings,
                 szz_index: dict | None = None,
                 obs_cutoff: datetime | None = None,
                 pr_base: str | None = None,
                 pr_head: str | None = None) -> dict:
    # SZZ range: prefer the corrected PR range from the orchestrator (the merge
    # commit's parent / branch tip), falling back to the API base/head.
    base = pr_base or (pr.get("base") or {}).get("sha")
    head = pr_head or pr.get("merge_commit_sha") or (pr.get("head") or {}).get("sha")
    # the PR's own commits can never be its revert or hotfix
    own = gitio.commits_in_range(repo, base, head) if (base and head) else set()
    d_rev = revert_delay(repo, pr, st, own)
    d_hot = hotfix_delay(repo, pr, changed, st, own)
    # SZZ ran only if an index was given; without one (or without a PR range)
    # there is no answer, which is null, not "no later fix"
    szz_ran = szz_index is not None and bool(base and head)
    d_szz = szz_delay(repo, pr, base, head, szz_index, st) if szz_ran else None
    ci_req, ci_opt, ci_checks = ci_fail_labels(api, pr)   # 'failure'|'success'|None

    return outcome_labels(pr, d_rev, d_hot, d_szz, szz_ran, (ci_req, ci_opt, ci_checks),
                          snapshot, obs_cutoff or snapshot, st)


def outcome_labels(pr: dict, d_rev: float | None, d_hot: float | None,
                   d_szz: float | None, szz_ran: bool,
                   ci: tuple[str | None, str | None, list[dict]],
                   snapshot: datetime, obs: datetime, st: config.Settings) -> dict:
    """build_labels' columns from what was found: the delays (null = not
    found by `obs`), whether SZZ ran, the merge commit's CI as ci_fail_labels
    returns it, the extraction time and the observation cutoff. Pure, so the
    outcome labeler computes the same columns from what it saw after merge."""
    ci_req, ci_opt, ci_checks = ci
    merged_at = _parse_ts(pr["merged_at"])
    obs_days = (obs - merged_at).total_seconds() / 86400.0
    rev_window_closed = obs_days >= st.revert_window_days
    hot_window_closed = obs_days >= st.hotfix_window_days

    rev = _within(d_rev, st.revert_window_days)
    hot = _within(d_hot, st.hotfix_window_days)
    ci_observed = ci_req is not None
    ci_fail = (ci_req == "failure")

    # label_bad counts only OBSERVED positives — an unobserved CI verdict does
    # NOT get silently counted as a pass that then forces label_bad False.
    bad = bool(rev or hot or ci_fail)
    return {
        # when each outcome happened (null = not observed by the cutoff)
        "days_to_revert": d_rev,
        "days_to_hotfix": d_hot,
        "days_to_szz_fix": d_szz,
        # booleans at the default windows
        "label_revert": rev,
        # tri-state: True failed / False passed / None unobserved (see ci_observed)
        "label_ci_fail": ci_fail if ci_observed else None,
        "label_ci_fail_optional": (ci_opt == "failure") if ci_opt is not None else None,
        "label_hotfix": hot,
        "label_szz_bug": (d_szz is not None) if szz_ran else None,   # any later fix (SZZ, needs --szz)
        # had the SZZ maturity window elapsed by the cutoff? null when it is not computable
        # (SZZ did not run, or szz_maturity_days is 0)
        "szz_window_closed": szz_window_closed(pr, obs, st) if szz_ran else None,
        "label_bad": bad,
        # observability — lets training drop/downweight immature or unobserved rows
        "ci_observed": ci_observed,
        "revert_window_closed": rev_window_closed,
        "hotfix_window_closed": hot_window_closed,
        "label_bad_observed": bool(ci_observed and rev_window_closed and hot_window_closed),
        # set by flaky.apply once the repo is mined: True when the CI failure came
        # only from checks flaky at merge time (then label_ci_fail is False)
        "ci_fail_flaky_only": (False if ci_observed else None),
        CI_SIDECAR: {"at": pr["merged_at"],
                     "failing": [c["name"] for c in ci_checks if c["conclusion"] in _CI_FAIL],
                     "rerun_passes": [c["name"] for c in ci_checks if c["rerun_pass"]]},
        # when this row was extracted, and how far forward outcomes could be seen
        "mined_at": snapshot.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "observed_through": obs.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
