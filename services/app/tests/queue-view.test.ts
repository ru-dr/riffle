import { describe, expect, test } from "bun:test";
import { pageList } from "../components/ui";
import { flatten, matches, needsText, PAGE_SIZE, paginate, parsePage, parseQuery, regroup } from "../lib/queue-view";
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

  test("25 per page; the second page shows 26 to 36", () => {
    expect(PAGE_SIZE).toBe(25);
    const p1 = paginate(items, 1);
    expect([p1.from, p1.to, p1.total, p1.pages, p1.items.length]).toEqual([1, 25, 36, 2, 25]);
    const p2 = paginate(items, 2);
    expect([p2.from, p2.to, p2.items[0], p2.items.at(-1)]).toEqual([26, 36, 26, 36]);
  });

  test("a page past the end shows the last page; below 1 shows the first", () => {
    expect(paginate(items, 9).page).toBe(2);
    expect(paginate(items, 0).page).toBe(1);
    expect(paginate(items, -3).page).toBe(1);
  });

  test("an empty list is one empty page, from 0 to 0", () => {
    expect(paginate([], 3)).toEqual({ items: [], page: 1, pages: 1, from: 0, to: 0, total: 0 });
  });

  test("an exact multiple has no empty trailing page", () => {
    expect(paginate(Array.from({ length: 50 }, (_, i) => i), 2).pages).toBe(2);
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

describe("rank positions across pages", () => {
  test("ranked groups are numbered from 1 and the numbers continue on later pages; unranked come last", () => {
    const rows = [
      ...Array.from({ length: 30 }, (_, i) => score({ rank_score: 1 - i / 100 })),
      ...Array.from({ length: 3 }, (_, i) => score({ rank_mode: "risk_first", rank_score: 0.9 - i / 10 })),
      unranked(),
      unranked(),
    ];
    const q = buildQueue(rows);
    const all = flatten(q.ranked, q.unranked);
    expect(all.length).toBe(35);

    const p2 = paginate(all, 2);
    expect(p2.items[0].n).toBe(26);
    const view = regroup(p2.items);
    expect(view.groups.map((g) => [g.mode, g.items.length])).toEqual([
      ["merge_first", 5],
      ["risk_first", 3],
    ]);
    expect(view.groups[0].items.map((e) => e.n)).toEqual([26, 27, 28, 29, 30]);
    expect(view.groups[1].items.map((e) => e.n)).toEqual([1, 2, 3]);
    expect(view.unranked.length).toBe(2);
    expect(view.unranked.every((e) => e.n === undefined && e.mode === null)).toBe(true);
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
