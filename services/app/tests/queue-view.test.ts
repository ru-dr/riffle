import { describe, expect, test } from "bun:test";
import { pageList } from "../components/ui";
import { flatten, matches, needsText, PAGE_SIZE, paginate, parsePage, parseQuery, parseStatus, regroup } from "../lib/queue-view";
import { buildQueue, type Score } from "../lib/ranking";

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
    rank_score: 0.5,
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
const unranked = (over: Partial<Score> = {}) =>
  score({ rank_score: null, rank_band: null, model_version: null, unranked_reason: "model_unavailable", ...over });

describe("paginate", () => {
  const items = Array.from({ length: 36 }, (_, i) => i + 1);

  test("10 per page; the last page shows 31 to 36", () => {
    expect(PAGE_SIZE).toBe(10);
    const p1 = paginate(items, 1);
    expect([p1.from, p1.to, p1.total, p1.pages, p1.items.length]).toEqual([1, 10, 36, 4, 10]);
    const p4 = paginate(items, 4);
    expect([p4.from, p4.to, p4.items[0], p4.items.at(-1)]).toEqual([31, 36, 31, 36]);
  });

  test("a page past the end shows the last page; below 1 shows the first", () => {
    expect(paginate(items, 9).page).toBe(4);
    expect(paginate(items, 0).page).toBe(1);
    expect(paginate(items, -3).page).toBe(1);
  });

  test("an empty list is one empty page, from 0 to 0", () => {
    expect(paginate([], 3)).toEqual({ items: [], page: 1, pages: 1, from: 0, to: 0, total: 0 });
  });

  test("an exact multiple has no empty trailing page", () => {
    expect(paginate(Array.from({ length: 50 }, (_, i) => i), 2).pages).toBe(5);
  });

  test("parsePage takes whole numbers of at least 1, else 1", () => {
    expect(parsePage("3")).toBe(3);
    for (const bad of [undefined, "", "0", "-1", "2.5", "abc", "1e400"]) expect(parsePage(bad)).toBe(1);
  });
});

describe("pageList", () => {
  test("few pages: all of them", () => {
    expect(pageList(1, 1)).toEqual([1]);
    expect(pageList(2, 3)).toEqual([1, 2, 3]);
  });
  test("many pages: first, last and the neighbours of the current one, with gaps", () => {
    expect(pageList(1, 10)).toEqual([1, 2, null, 10]);
    expect(pageList(5, 10)).toEqual([1, null, 4, 5, 6, null, 10]);
    expect(pageList(10, 10)).toEqual([1, null, 9, 10]);
  });
  test("a gap of exactly one page shows that page instead of an ellipsis", () => {
    expect(pageList(4, 10)).toEqual([1, 2, 3, 4, 5, null, 10]);
  });
});

describe("ranked and unranked views", () => {
  test("?status= is the unranked view only when it says so", () => {
    expect(parseStatus("unranked")).toBe("unranked");
    for (const raw of [undefined, "", "ranked", "UNRANKED", "all"]) expect(parseStatus(raw)).toBe("ranked");
  });

  const rows = [
    ...Array.from({ length: 13 }, (_, i) => score({ rank_score: 1 - i / 100 })),
    ...Array.from({ length: 3 }, (_, i) => score({ rank_mode: "risk_first", rank_score: 0.9 - i / 10 })),
    unranked({ scored_at: new Date("2026-12-01T09:00:00Z") }),
    unranked({ scored_at: new Date("2026-12-02T09:00:00Z") }),
  ];
  const q = buildQueue(rows);

  test("the ranked view holds no unranked PR, and rank numbers continue across pages", () => {
    const ranked = flatten(q.ranked, []);
    expect(ranked.length).toBe(16);
    expect(ranked.every((e) => e.mode !== null)).toBe(true);
    const p2 = paginate(ranked, 2);
    expect(p2.items[0].n).toBe(11);
    const view = regroup(p2.items);
    expect(view.groups.map((g) => [g.mode, g.items.map((e) => e.n)])).toEqual([
      ["merge_first", [11, 12, 13]],
      ["risk_first", [1, 2, 3]],
    ]);
    expect(view.unranked).toEqual([]);
  });

  test("the unranked view holds only unranked PRs, newest first, without numbers", () => {
    const view = regroup(paginate(flatten([], q.unranked), 1).items);
    expect(view.groups).toEqual([]);
    expect(view.unranked.map((e) => e.s.scored_at.toISOString())).toEqual(["2026-12-02T09:00:00.000Z", "2026-12-01T09:00:00.000Z"]);
    expect(view.unranked.every((e) => e.n === undefined)).toBe(true);
  });
});

describe("search", () => {
  const pr = { repo: "acme-corp/payments", pr_number: 123 };

  test("an empty or blank query is no search", () => {
    expect(parseQuery(undefined)).toBeNull();
    expect(parseQuery("   ")).toBeNull();
  });

  test("a number, with or without #, matches only that PR number", () => {
    for (const raw of ["123", "#123", " #123 "]) {
      const q = parseQuery(raw)!;
      expect(q.number).toBe(123);
      expect(needsText(q)).toBe(false);
      expect(matches(pr, q)).toBe(true);
      expect(matches({ ...pr, pr_number: 1234 }, q)).toBe(false);
    }
  });

  test("words match the repo without GitHub's details", () => {
    const q = parseQuery("Payments")!;
    expect(needsText(q)).toBe(true);
    expect(matches(pr, q)).toBe(true);
    expect(matches({ ...pr, repo: "acme-corp/web" }, q)).toBe(false);
  });

  test("words match the title and the author, case-insensitively", () => {
    const text = { title: "Fix the Retry loop in checkout", author: "octocat" };
    expect(matches({ ...pr, repo: "acme-corp/web" }, parseQuery("retry")!, text)).toBe(true);
    expect(matches({ ...pr, repo: "acme-corp/web" }, parseQuery("OCTO")!, text)).toBe(true);
    expect(matches({ ...pr, repo: "acme-corp/web" }, parseQuery("refactor")!, text)).toBe(false);
  });

  test("every word must match, each anywhere", () => {
    const text = { title: "Fix the retry loop", author: "octocat" };
    expect(matches(pr, parseQuery("payments retry")!, text)).toBe(true);
    expect(matches(pr, parseQuery("payments refactor")!, text)).toBe(false);
  });

  test("without GitHub's details, a title word does not match", () => {
    expect(matches(pr, parseQuery("retry")!)).toBe(false);
  });

  test("a long query is cut to 100 characters", () => {
    expect(parseQuery("x".repeat(300))!.raw.length).toBe(100);
  });
});
