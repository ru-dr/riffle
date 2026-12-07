"""library.py: one open PR mined with inputs the caller keeps (ADR 0027).

The library row must be the batch row: the same PR, mined by mine_repo() and by library.mine_open_pr(), has
the same feature columns. Offline: throwaway git repos, no API."""
from __future__ import annotations

import os
import pathlib
import subprocess
import sys

import pytest

MINER = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(MINER))

import config  # noqa: E402
import gitio  # noqa: E402
import library  # noqa: E402
import mine_repo  # noqa: E402
from labels import POST_MERGE_COLUMNS  # noqa: E402
from merge_labels import COLUMNS as MERGE_LABEL_COLUMNS  # noqa: E402
from features import llm_flags  # noqa: E402


def _git(repo, *args, date="2025-03-01T00:00:00Z", author="A <a@example.com>"):
    name, _, mail = author.partition(" <")
    env = dict(os.environ, GIT_AUTHOR_NAME=name, GIT_AUTHOR_EMAIL=mail.rstrip(">"),
               GIT_COMMITTER_NAME=name, GIT_COMMITTER_EMAIL=mail.rstrip(">"),
               GIT_AUTHOR_DATE=date, GIT_COMMITTER_DATE=date)
    return subprocess.run(["git", *args], cwd=repo, env=env, check=True, capture_output=True,
                          text=True).stdout.strip()


def _settings(tmp_path, **kw):
    st = config.Settings()
    st.enable_llm = False
    st.enable_github_api = False
    st.enable_deps_cve = False
    st.enable_semgrep = False
    st.enable_szz = False
    st.pr_discovery = "git"
    st.min_age_days = 0
    st.workers = 2
    st.enable_snapshots = False
    st.ci_cache_dir = str(tmp_path / "cache")
    for k, v in kw.items():
        setattr(st, k, v)
    return st


def _commit(r, msg, files, date, author="A <a@example.com>"):
    for path, text in files.items():
        p = r / path
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text)
    _git(r, "add", ".")
    _git(r, "commit", "-qm", msg, date=date, author=author)
    return _git(r, "rev-parse", "HEAD")


@pytest.fixture()
def history_repo(tmp_path):
    """A repo with some history and three squash-merged PRs (#1 to #3), by two authors."""
    r = tmp_path / "hist"
    r.mkdir()
    _git(r, "init", "-q", "-b", "main")
    body = "".join(f"def f{i}():\n    return {i}\n" for i in range(15))
    _commit(r, "init", {"src/a.py": body, "src/b.py": body, "tests/test_a.py": "def test():\n    pass\n"},
            "2025-01-01T00:00:00Z")
    _commit(r, "fix: off by one in f3", {"src/a.py": body.replace("return 3", "return 4")},
            "2025-01-05T00:00:00Z", author="Bob <bob@example.com>")
    _commit(r, "feature one (#1)", {"src/b.py": body + "def g():\n    return 1\n"},
            "2025-01-10T00:00:00Z", author="Alice <alice@example.com>")
    _commit(r, "touch a and tests (#2)", {"src/a.py": body + "def h():\n    return 2\n",
                                         "tests/test_a.py": "def test():\n    assert True\n"},
            "2025-01-20T00:00:00Z", author="Alice <alice@example.com>")
    _commit(r, "rename-ish change (#3)", {"src/c.py": "x = 1\n", "src/b.py": body + "def g():\n    return 3\n"},
            "2025-02-01T00:00:00Z", author="Bob <bob@example.com>")
    return r


# columns that differ between a merged PR and the same change still open, by design
_NOT_FEATURES = (set(POST_MERGE_COLUMNS) | set(MERGE_LABEL_COLUMNS)
                 | {"open_snapshot", "base_behind_by", "merged_at", "merge_via", "created_at", "closed_at",
                    "mined_at", "observed_through"})


def _as_open(row: dict, created_at: str) -> dict:
    """The API PR object of the batch row's PR, as if it were still open at its head."""
    return {"number": row["pr_number"], "head": {"sha": row["head_sha"]},
            "base": {"sha": row["base_sha"], "ref": "main"}, "created_at": created_at,
            "title": None, "body": "", "user": None, "author_association": None, "milestone": None}


def test_library_row_has_the_batch_rows_features(history_repo, tmp_path):
    st = _settings(tmp_path)
    out = tmp_path / "o.jsonl"
    batch = mine_repo.mine_repo(str(history_repo), "ex", "hist", st, out_path=str(out))
    assert {r["pr_number"] for r in batch} == {1, 2, 3}
    # the checkpoint keeps each row's sidecars: the history the repo-wide columns are computed from
    history_rows = mine_repo.read_checkpoint(str(out) + ".partial.jsonl")
    assert len(history_rows) == 3

    setup = library.prepare_repo(str(history_repo), "ex", "hist", _settings(tmp_path),
                                 state_dir=str(tmp_path / "state"))
    assert setup.author_pr_times and setup.evidence is None
    for b in batch:
        subject = gitio._run(str(history_repo), "show", "-s", "--format=%s", b["head_sha"]).strip()
        pr = _as_open(b, b["created_at"])
        pr["title"] = subject
        lib = library.mine_open_pr(setup, pr, token=None, open_prs=[], history_rows=history_rows,
                                   history_with_unmerged=st.enable_merge_outcome)
        assert lib is not None
        assert set(lib) == set(b), "the library row has the dataset's columns, no more, no fewer"
        diff = {k: (b[k], lib[k]) for k in b if k not in _NOT_FEATURES and b[k] != lib[k]}
        assert diff == {}, f"PR #{b['pr_number']}: features differ: {diff}"
        assert lib["author_prs_merged_repo"] == b["author_prs_merged_repo"]


@pytest.fixture()
def open_pr_repo(tmp_path):
    """main with a PR branch that forked one commit before main's tip."""
    r = tmp_path / "open"
    r.mkdir()
    _git(r, "init", "-q", "-b", "main")
    body = "".join(f"def f{i}():\n    return {i}\n" for i in range(10))
    fork = _commit(r, "init", {"src/a.py": body, "src/b.py": body}, "2025-01-01T00:00:00Z")
    _commit(r, "earlier (#1)", {"src/b.py": body + "x = 1\n"}, "2025-01-02T00:00:00Z")
    fork = _git(r, "rev-parse", "HEAD")
    _git(r, "checkout", "-qb", "feature")
    head = _commit(r, "change a", {"src/a.py": body + "def new():\n    return 0\n"}, "2025-01-03T00:00:00Z",
                   author="Carol <carol@example.com>")
    _git(r, "checkout", "-qb", "other", fork)
    other = _commit(r, "also change a", {"src/a.py": body.replace("return 9", "return 90")},
                    "2025-01-02T12:00:00Z", author="Dan <dan@example.com>")
    _git(r, "checkout", "-q", "main")
    tip = _commit(r, "main moves on", {"src/b.py": body + "x = 2\n"}, "2025-01-04T00:00:00Z")
    return r, fork, head, tip, other


def _open_pr(num, head, base, created):
    return {"number": num, "head": {"sha": head, "ref": "feature"}, "base": {"sha": base, "ref": "main"},
            "created_at": created, "title": "change a", "body": "Adds new().", "user": {"login": "carol"},
            "author_association": "CONTRIBUTOR", "milestone": None}


def test_an_open_pr_row_has_null_outcomes_and_its_current_diff(open_pr_repo, tmp_path):
    r, fork, head, tip, _other = open_pr_repo
    setup = library.prepare_repo(str(r), "ex", "open", _settings(tmp_path), state_dir=str(tmp_path / "st"))
    row = library.mine_open_pr(setup, _open_pr(7, head, tip, "2025-01-03T00:00:00Z"), token=None)
    assert row["repo"] == "ex/open" and row["pr_number"] == 7
    assert row["head_sha"] == head and row["base_sha"] == fork
    assert row["open_snapshot"] == "exact"
    assert row["base_behind_by"] == 1                         # main moved one commit past the fork
    assert row["created_at"] == "2025-01-03T00:00:00Z"
    assert row["NF"] == 1 and row["LA"] == 2
    # the PR is open: no outcome, no label; the LLM is off; unknowns stay null, never zero
    for col in (*POST_MERGE_COLUMNS, *MERGE_LABEL_COLUMNS, *llm_flags.FLAG_SCHEMA):
        assert row[col] is None, col
    assert row["merged_at"] is None and row["observed_through"] is None
    assert row["concurrent_open_prs_same_files"] is None     # no open-PR list given: unknown
    assert row["author_confirmed_maintainer"] is None         # no maintainer evidence saved
    assert row["similar_pr_count"] is None and row["repo_outside_merge_rate"] is None   # no history given
    assert row["semgrep_findings_new"] is None and row["osv_vulns_introduced"] is None
    assert row["miner_version"] == mine_repo.__version__
    assert not any(k.startswith("_") for k in row)


def test_concurrency_counts_the_other_open_prs(open_pr_repo, tmp_path):
    r, _fork, head, tip, other = open_pr_repo
    setup = library.prepare_repo(str(r), "ex", "open", _settings(tmp_path), state_dir=str(tmp_path / "st"))
    target = _open_pr(7, head, tip, "2025-01-03T00:00:00Z")
    earlier = _open_pr(6, other, tip, "2025-01-02T12:00:00Z")
    later = _open_pr(8, other, tip, "2025-01-05T00:00:00Z")   # opened after #7: never counts for it
    row = library.mine_open_pr(setup, target, token=None, open_prs=[target, earlier, later])
    assert row["concurrent_open_prs_same_files"] == 1
    assert library.mine_open_pr(setup, target, token=None, open_prs=[])["concurrent_open_prs_same_files"] == 0


def test_maintainer_evidence_from_the_state_dir(open_pr_repo, tmp_path):
    from datetime import datetime, timezone
    import maintainers
    r, _fork, head, tip, _other = open_pr_repo
    state = tmp_path / "st"
    maintainers.Evidence({"carol": datetime(2024, 6, 1, tzinfo=timezone.utc)}).save(str(state))
    setup = library.prepare_repo(str(r), "ex", "open", _settings(tmp_path), state_dir=str(state))
    row = library.mine_open_pr(setup, _open_pr(7, head, tip, "2025-01-03T00:00:00Z"), token=None)
    assert row["author_confirmed_maintainer"] is True


def test_a_head_that_cannot_be_fetched_raises(open_pr_repo, tmp_path, monkeypatch):
    r, _fork, _head, tip, _other = open_pr_repo
    monkeypatch.setattr(gitio, "fetch_pr_heads", lambda repo, nums, **k: [])
    monkeypatch.setattr(gitio, "fetch_shas", lambda repo, shas, **k: [])
    setup = library.prepare_repo(str(r), "ex", "open", _settings(tmp_path), state_dir=str(tmp_path / "st"))
    with pytest.raises(library.HeadUnavailable):
        library.mine_open_pr(setup, _open_pr(7, "f" * 40, tip, "2025-01-03T00:00:00Z"), token=None)


def test_prepare_again_reads_only_new_commits(open_pr_repo, tmp_path):
    r, _fork, _head, _tip, _other = open_pr_repo
    st = _settings(tmp_path)
    setup = library.prepare_repo(str(r), "ex", "open", st, state_dir=str(tmp_path / "st"))
    before = set(gitio._numstat_cache(str(r)))
    new = _commit(r, "later (#9)", {"src/b.py": "y = 3\n"}, "2025-01-06T00:00:00Z")
    again = library.prepare_repo(str(r), "ex", "open", st, state_dir=str(tmp_path / "st"), previous=setup)
    extended = dict(gitio._numstat_cache(str(r)))
    assert set(extended) == before | {new}
    assert again.ref_tips["refs/heads/main"] == new
    assert 9 in {p["number"] for p in again.merged_prs}
    # the same as a cache built from scratch
    gitio.forget_numstat_cache(str(r))
    full = gitio._numstat_cache(str(r))
    assert set(full) == set(extended)
    assert all(full[s][1] == extended[s][1] for s in full)


def test_live_settings_leave_the_slow_and_outside_sources_off(tmp_path):
    on = dict(enable_llm=True, enable_semgrep=True, enable_deps_cve=True, enable_szz=True)
    st = library.live_settings(_settings(tmp_path, **on))
    assert not (st.enable_llm or st.enable_semgrep or st.enable_deps_cve or st.enable_szz
                or st.enable_snapshots or st.enable_merge_outcome)
    assert library.DISABLED_SOURCES == ("llm", "semgrep", "osv")
    opted = library.live_settings(_settings(tmp_path, **on), enrich=("llm", "osv"))
    assert opted.enable_llm and opted.enable_deps_cve and not opted.enable_semgrep
    assert library.disabled_sources(("llm", "osv")) == ["semgrep"]


def _fake_llm(monkeypatch, answer=True):
    """The API backend with a fake model: a fixed answer that depends on the diff, or no answer at all."""
    def call(diff, st, system=None, prefix=""):
        llm_flags._note_model(st.llm_model, "fake-model-1")
        if not answer:
            return None
        return {**{k: (v[0] if isinstance(v, list) else False if v == "bool" else 0)
                   for k, v in llm_flags.FLAG_SCHEMA.items()},
                "semantic_risk_1to5": len(diff) % 5 + 1, "change_intent": "feat"}
    monkeypatch.setattr(llm_flags, "_call_llm", call)


_LLM = dict(enable_llm=True, llm_backend="api", llm_api_key="test", llm_model="fake", llm_scope="all",
            llm_row_retries=0)


def test_an_opted_in_live_row_has_the_batch_rows_llm_columns(history_repo, tmp_path, monkeypatch):
    """Parity with the LLM on: the same scope and skip rules, the same answer columns and llm_model."""
    _fake_llm(monkeypatch)
    out = tmp_path / "o.jsonl"
    batch = mine_repo.mine_repo(str(history_repo), "ex", "hist", _settings(tmp_path, **_LLM), out_path=str(out))
    history_rows = mine_repo.read_checkpoint(str(out) + ".partial.jsonl")
    assert any(b["semantic_risk_1to5"] is not None for b in batch)
    setup = library.prepare_repo(str(history_repo), "ex", "hist", _settings(tmp_path, **_LLM),
                                 state_dir=str(tmp_path / "state"))
    for b in batch:
        pr = _as_open(b, b["created_at"])
        pr["title"] = gitio._run(str(history_repo), "show", "-s", "--format=%s", b["head_sha"]).strip()
        report = {}
        lib = library.mine_open_pr(setup, pr, token=None, settings=_settings(tmp_path, **_LLM), open_prs=[],
                                   history_rows=history_rows, enrich=("llm",), report=report)
        diff = {k: (b[k], lib[k]) for k in b if k not in _NOT_FEATURES and b[k] != lib[k]}
        assert diff == {}, f"PR #{b['pr_number']}: features differ: {diff}"
        assert report["llm_status"] == ("ok" if b["semantic_risk_1to5"] is not None else "skipped")
        assert lib["llm_model"] == b["llm_model"] == "fake-model-1"


def test_a_failed_live_llm_call_leaves_nulls_and_says_so(open_pr_repo, tmp_path, monkeypatch):
    """Batch stops the repo on a failure; live never does: the row is made, its LLM columns null, status fail."""
    _fake_llm(monkeypatch, answer=False)
    r, _fork, head, tip, _other = open_pr_repo
    setup = library.prepare_repo(str(r), "ex", "open", _settings(tmp_path), state_dir=str(tmp_path / "st"))
    report = {}
    row = library.mine_open_pr(setup, _open_pr(7, head, tip, "2025-01-03T00:00:00Z"), token=None,
                               settings=_settings(tmp_path, **_LLM), enrich=("llm",), report=report)
    assert report["llm_status"] == "fail"
    assert row is not None and all(row[c] is None for c in llm_flags.FLAG_SCHEMA)
    off = {}
    library.mine_open_pr(setup, _open_pr(7, head, tip, "2025-01-03T00:00:00Z"), token=None,
                         settings=_settings(tmp_path, **_LLM), report=off)
    assert off["llm_status"] == "off"                       # not opted in: never called


def test_gonka_signature_verifies_with_low_s():
    pytest.importorskip("cryptography")
    import base64
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
    from features import gonka
    key = "1f" * 32
    sig = base64.b64decode(gonka.sign(key, b'{"a":1}', 1700000000000000000, "gonka1provider"))
    r, s = int.from_bytes(sig[:32], "big"), int.from_bytes(sig[32:], "big")
    assert len(sig) == 64 and s <= gonka._N // 2
    gonka._key(key).public_key().verify(encode_dss_signature(r, s), b'{"a":1}1700000000000000000gonka1provider',
                                        ec.ECDSA(hashes.SHA256()))


def test_an_open_pr_row_validates_against_the_dataset_contract(open_pr_repo, tmp_path):
    import json
    jsonschema = pytest.importorskip("jsonschema")
    schema = json.loads((MINER.parents[2] / "contracts" / "mined_dataset.schema.json").read_text())
    r, _fork, head, tip, _other = open_pr_repo
    setup = library.prepare_repo(str(r), "ex", "open", _settings(tmp_path), state_dir=str(tmp_path / "st"))
    row = library.mine_open_pr(setup, _open_pr(7, head, tip, "2025-01-03T00:00:00Z"), token=None, open_prs=[])
    assert set(row) == set(schema["properties"])
    errors = sorted(jsonschema.Draft202012Validator(schema).iter_errors(json.loads(json.dumps(row, default=str))),
                    key=str)
    assert not errors, [e.message for e in errors[:5]]
