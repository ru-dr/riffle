#!/usr/bin/env python3
"""
llm_agreement.py: does a candidate LLM (e.g. Gonka) answer the 23 flags as the recorded reference model did?

Samples rows of a mined dataset whose LLM answer came from --reference (llm_model), whose repo is cloned under
--clone-dir, then asks the configured backend (LLM_BACKEND, LLM_MODEL and its keys, as the miner reads them) about
the same diffs, built and sent exactly as the miner does. Reports per-flag agreement with the recorded answers.
Answers go to --answers as they arrive, so a stopped run resumes.

  LLM_BACKEND=gonka GONKA_PRIVATE_KEY=... GONKA_ADDRESS=gonka1... \\
  LLM_MODEL=Qwen/Qwen3-235B-A22B-Instruct-2507-FP8 \\
  python llm_agreement.py --dataset dataset.parquet --clone-dir cloned_repos --n 200

A broker with a plain key: LLM_BACKEND=api LLM_BASE_URL=https://proxy.gonkabroker.com/v1 LLM_API_KEY=...
"""
from __future__ import annotations

import argparse
import json
import os
import random
import sys

import config
import snapshot_capture as cap
from features import llm_flags
from snapshots import _read_rows

ORDINAL = ("semantic_risk_1to5", "unrelated_change_share", "satd_added")


def _repo_key(repo) -> str:
    parts = [x for x in str(repo or "").strip().rstrip("/").removesuffix(".git").replace("\\", "/").split("/") if x]
    return "/".join(parts[-2:]) if len(parts) >= 2 else str(repo)


def sample(rows: list[dict], clone_dir: str, reference: str, n: int, seed: int) -> list[dict]:
    """Rows the reference model answered (so in scope and not trivial, as the miner decided), repo cloned."""
    ok = []
    for r in rows:
        clone = os.path.join(clone_dir, _repo_key(r.get("repo")).replace("/", "_"))
        if (r.get("llm_model") == reference and r.get("semantic_risk_1to5") is not None
                and r.get("base_sha") and r.get("head_sha") and os.path.isdir(clone)):
            ok.append(dict(r, _clone=clone, _key=f"{_repo_key(r['repo'])}#{r['pr_number']}"))
    ok.sort(key=lambda r: r["_key"])
    random.Random(seed).shuffle(ok)
    return ok[:n]


def agreement(pairs: list[tuple[dict, dict]]) -> dict:
    """{flag: share equal}, "within_1" for the ordinal flags, "overall" (pooled) and "macro" (mean of flags)."""
    out, total, same_total = {}, 0, 0
    for flag in llm_flags.FLAG_SCHEMA:
        both = [(a.get(flag), b.get(flag)) for a, b in pairs]
        both = [(x, y) for x, y in both if x is not None and y is not None]
        same = sum(1 for x, y in both if x == y)
        out[flag] = round(same / len(both), 3) if both else None
        if flag in ORDINAL and both:
            out[f"{flag}_within_1"] = round(sum(1 for x, y in both if abs(int(x) - int(y)) <= 1) / len(both), 3)
        total, same_total = total + len(both), same_total + same
    out["overall"] = round(same_total / total, 3) if total else None
    shares = [out[f] for f in llm_flags.FLAG_SCHEMA if out[f] is not None]
    out["macro"] = round(sum(shares) / len(shares), 3) if shares else None
    out["pairs"] = len(pairs)
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dataset", required=True)
    ap.add_argument("--clone-dir", default="cloned_repos")
    ap.add_argument("--reference", default="claude-haiku-5-5", help="the llm_model whose answers are the reference")
    ap.add_argument("--n", type=int, default=200)
    ap.add_argument("--seed", type=int, default=13)
    ap.add_argument("--answers", default="llm_agreement_answers.jsonl")
    ap.add_argument("--json", help="also write the report here")
    ap.add_argument("--dry-run", action="store_true", help="show the sample size, call nothing")
    args = ap.parse_args()

    st = config.Settings()
    st.enable_llm = True
    why = llm_flags.unavailable_reason(st)
    rows = sample(_read_rows(args.dataset), args.clone_dir, args.reference, args.n, args.seed)
    done = {r["key"]: r["flags"] for r in cap.read_jsonl(args.answers)
            if r.get("flags") and r.get("model") == st.llm_model}
    todo = [r for r in rows if r["_key"] not in done]
    print(f"[agreement] {len(rows)} PRs answered by {args.reference} with a clone; {len(todo)} calls to make to "
          f"{st.llm_backend}/{st.llm_model}", file=sys.stderr)
    if args.dry_run:
        return
    if why:
        raise SystemExit(f"[agreement] {why}")
    with open(args.answers, "a", encoding="utf-8") as fh:
        for i, r in enumerate(todo, 1):
            got = llm_flags.fetch(r["_clone"], r["base_sha"], r["head_sha"], st)
            if got["status"] != "ok":
                print(f"[agreement] {r['_key']}: {got['status']}; asked again on the next run", file=sys.stderr)
                continue
            done[r["_key"]] = got["raw"]
            fh.write(json.dumps({"model": st.llm_model, "key": r["_key"], "flags": got["raw"]}) + "\n")
            fh.flush()
            if i % 25 == 0:
                print(f"[agreement] {i}/{len(todo)}", file=sys.stderr)
    pairs = [({k: r.get(k) for k in llm_flags.FLAG_SCHEMA}, done[r["_key"]]) for r in rows if r["_key"] in done]
    rep = agreement(pairs)
    print(f"\n{st.llm_model} vs {args.reference}: {rep['pairs']} PRs; overall {rep['overall']}, macro {rep['macro']}")
    for k in sorted(k for k in rep if k not in ("overall", "macro", "pairs")):
        print(f"  {k:40} {rep[k]}")
    if args.json:
        with open(args.json, "w", encoding="utf-8") as fh:
            json.dump(rep, fh, indent=2)


if __name__ == "__main__":
    main()
