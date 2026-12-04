import { describe, expect, test } from "bun:test";
import { buildQueue, latestPerPr, pct, type Score } from "../lib/ranking";
import { stage } from "../lib/onboarding";

let n = 0;
function score(over: Partial<Score>): Score {
  n++;
  return {
    delivery_id: `d${n}`,
    repo: "acme-corp/payments",
    pr_number: n,
    head_sha: "a".repeat(40),
    trigger: "opened",
    p_lands_clean: 0.5,
    p_lands_after_rework: 0.2,
    p_goes_nowhere: 0.3,
    rank_score: 0.62,
    rank_mode: "merge_first",
    rank_band: "standard",
    model_version: "riffle-outcome-setup-g/7/new_repos",
    miner_version: "9.0.0",
    unranked_reason: null,
    explanation: null,
    scored_at: new Date("2026-12-01T10:00:00Z"),
    ...over,
  };
}

const unranked = (over: Partial<Score>) =>
  score({ rank_score: null, rank_band: null, model_version: null, unranked_reason: "model_unavailable", ...over });

describe("buildQueue", () => {
  test("ranked PRs sorted by rank_score, highest first", () => {
    const q = buildQueue([score({ pr_number: 1, rank_score: 0.3 }), score({ pr_number: 2, rank_score: 0.9 }), score({ pr_number: 3, rank_score: 0.6 })]);
    expect(q.ranked).toHaveLength(1);
    expect(q.ranked[0].items.map((s) => s.pr_number)).toEqual([2, 3, 1]);
  });

  test("rank scores of different modes are not compared: one group per mode, in a fixed order", () => {
    const q = buildQueue([
      score({ pr_number: 1, rank_mode: "risk_first", rank_score: 0.99 }),
      score({ pr_number: 2, rank_mode: "merge_first", rank_score: 0.1 }),
      score({ pr_number: 3, rank_mode: "merge_first", rank_score: 0.5 }),
    ]);
    expect(q.ranked.map((g) => g.mode)).toEqual(["merge_first", "risk_first"]);
    expect(q.ranked[0].items.map((s) => s.pr_number)).toEqual([3, 2]);
    expect(q.ranked[1].items.map((s) => s.pr_number)).toEqual([1]);
  });

  test("ties go to the PR that has waited longest, then a stable order", () => {
    const q = buildQueue([
      score({ pr_number: 5, scored_at: new Date("2026-12-02T00:00:00Z") }),
      score({ pr_number: 4, scored_at: new Date("2026-12-01T00:00:00Z") }),
      score({ pr_number: 6, scored_at: new Date("2026-12-01T00:00:00Z") }),
    ]);
    expect(q.ranked[0].items.map((s) => s.pr_number)).toEqual([4, 6, 5]);
  });

  test("unranked PRs are never dropped: they follow, newest first, with their reason (fail open)", () => {
    const q = buildQueue([
      unranked({ pr_number: 1, scored_at: new Date("2026-12-01T00:00:00Z") }),
      score({ pr_number: 2 }),
      unranked({ pr_number: 3, unranked_reason: "scoring_failed", scored_at: new Date("2026-12-02T00:00:00Z") }),
    ]);
    expect(q.ranked[0].items.map((s) => s.pr_number)).toEqual([2]);
    expect(q.unranked.map((s) => [s.pr_number, s.unranked_reason])).toEqual([
      [3, "scoring_failed"],
      [1, "model_unavailable"],
    ]);
  });

  test("only the latest score of a PR counts, ranked or not", () => {
    const old = score({ pr_number: 9, rank_score: 0.9, scored_at: new Date("2026-12-01T00:00:00Z") });
    const now = unranked({ pr_number: 9, scored_at: new Date("2026-12-02T00:00:00Z") });
    expect(latestPerPr([now, old])).toEqual([now]);
    const q = buildQueue([old, now]);
    expect(q.ranked).toEqual([]);
    expect(q.unranked).toEqual([now]);
  });

  test("an empty queue", () => {
    expect(buildQueue([])).toEqual({ ranked: [], unranked: [] });
  });
});

test("probabilities: null stays unknown, never 0", () => {
  expect(pct(null)).toBe("–");
  expect(pct(0)).toBe("0%");
  expect(pct(0.426)).toBe("43%");
});

describe("onboarding stage", () => {
  const tenant = {
    tenant_id: "1",
    account_login: "acme-corp",
    account_type: "Organization" as const,
    status: "active" as const,
    installed_at: new Date(),
  };
  test("no tenants row yet: registering", () => {
    expect(stage({ tenant: null, repos: 0, scores: 0 })).toBe("registering");
  });
  test("registered without scores: waiting; with scores: ready", () => {
    expect(stage({ tenant, repos: 3, scores: 0 })).toBe("waiting");
    expect(stage({ tenant, repos: 3, scores: 1 })).toBe("ready");
  });
  test("suspended and uninstalled tenants say so", () => {
    expect(stage({ tenant: { ...tenant, status: "suspended" }, repos: 1, scores: 5 })).toBe("suspended");
    expect(stage({ tenant: { ...tenant, status: "deleting" }, repos: 1, scores: 5 })).toBe("deleting");
  });
});
