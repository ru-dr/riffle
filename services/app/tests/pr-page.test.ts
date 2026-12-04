// The PR page's pure logic: diff parsing and truncation, CI state mapping, Loki log lines, and the
// restated score rule.
import { describe, expect, test } from "bun:test";
import { baseDeliveryId, buildTimeline, logql, parseLine, queryActivity, type LogEntry } from "../lib/activity";
import { checkRunState, ciItems, duration, statusState, summarise, type CheckRun, type CommitStatus } from "../lib/checks";
import { langFor, parsePatch, planDiff, type PrFile } from "../lib/diff";
import { bandContext, parseModelVersion, rankTerms } from "../lib/explain";

const ns = (iso: string) => (BigInt(Date.parse(iso)) * 1_000_000n).toString();
const entry = (iso: string, o: object, labels: Record<string, string> = {}): LogEntry => ({ ts: ns(iso), line: JSON.stringify(o), labels });

describe("parsePatch", () => {
  test("numbers old and new lines from the hunk header", () => {
    const lines = parsePatch("@@ -10,3 +10,4 @@ fn main\n ctx\n-old\n+new\n+added\n\\ No newline at end of file");
    expect(lines.map((l) => l.kind)).toEqual(["hunk", "ctx", "del", "add", "add", "note"]);
    expect(lines[1]).toMatchObject({ text: "ctx", old: 10, new: 10 });
    expect(lines[2]).toMatchObject({ text: "old", old: 11 });
    expect(lines[3]).toMatchObject({ text: "new", new: 11 });
    expect(lines[4]).toMatchObject({ new: 12 });
    expect(lines[5].text).toBe("No newline at end of file");
  });
});

const file = (name: string, n: number, over: Partial<PrFile> = {}): PrFile => ({
  filename: name,
  status: "modified",
  additions: n,
  deletions: 0,
  changes: n,
  patch: `@@ -1,0 +1,${n} @@\n` + Array.from({ length: n }, (_, i) => `+line ${i}`).join("\n"),
  ...over,
});

describe("planDiff", () => {
  test("small files are shown whole", () => {
    const [p] = planDiff([file("a.ts", 3)]);
    expect(p.lines).toHaveLength(4);
    expect(p.cut).toBeNull();
  });

  test("a file over the per-file limit shows its start and says it was cut", () => {
    const [p] = planDiff([file("big.ts", 50)], 10, 1000);
    expect(p.lines).toHaveLength(10);
    expect(p.total).toBe(51);
    expect(p.cut).toBe("file_too_large");
  });

  test("once the page budget is used, later files show nothing and link to GitHub", () => {
    const ps = planDiff([file("a.ts", 9), file("b.ts", 9), file("c.ts", 9)], 100, 15);
    expect(ps.map((p) => p.lines.length)).toEqual([10, 5, 0]);
    expect(ps.map((p) => p.cut)).toEqual([null, "budget", "budget"]);
  });

  test("a file without a patch is withheld by GitHub, unless nothing changed (pure rename)", () => {
    const [bin, rename] = planDiff([
      file("logo.png", 0, { patch: undefined, changes: 12 }),
      file("b.ts", 0, { patch: undefined, changes: 0, status: "renamed", previous_filename: "a.ts" }),
    ]);
    expect(bin.cut).toBe("no_patch");
    expect(rename.cut).toBeNull();
  });

  test("languages by extension and name", () => {
    expect(langFor("src/app.tsx")).toBe("tsx");
    expect(langFor("x/Dockerfile")).toBe("dockerfile");
    expect(langFor("main.go")).toBe("go");
    expect(langFor("LICENSE")).toBe("text");
  });
});

const run = (over: Partial<CheckRun>): CheckRun => ({
  id: 1,
  name: "test",
  status: "completed",
  conclusion: "success",
  started_at: "2026-12-01T10:00:00Z",
  completed_at: "2026-12-01T10:03:12Z",
  html_url: "https://github.com/x",
  app: { slug: "github-actions", name: "GitHub Actions" },
  ...over,
});

describe("CI states", () => {
  test("check runs: not completed is pending; conclusions map to states", () => {
    expect(checkRunState({ status: "in_progress", conclusion: null })).toBe("pending");
    expect(checkRunState({ status: "queued", conclusion: null })).toBe("pending");
    expect(checkRunState({ status: "completed", conclusion: "timed_out" })).toBe("failure");
    expect(checkRunState({ status: "completed", conclusion: "startup_failure" })).toBe("failure");
    expect(checkRunState({ status: "completed", conclusion: "stale" })).toBe("neutral");
    expect(checkRunState({ status: "completed", conclusion: "skipped" })).toBe("skipped");
    expect(checkRunState({ status: "completed", conclusion: "action_required" })).toBe("action_required");
  });

  test("statuses: error counts as failure", () => {
    expect(statusState({ state: "error" })).toBe("failure");
    expect(statusState({ state: "pending" })).toBe("pending");
  });

  test("Riffle's check first, then failures, a re-run replaces the older run, durations", () => {
    const status: CommitStatus = {
      context: "ci/legacy",
      state: "failure",
      description: "1 test failed",
      target_url: null,
      created_at: "2026-12-01T10:00:00Z",
      updated_at: "2026-12-01T10:00:45Z",
    };
    const items = ciItems(
      [
        run({ id: 1, name: "build", conclusion: "failure" }),
        run({ id: 2, name: "build", conclusion: "success" }),
        run({ id: 3, name: "lint", status: "in_progress", conclusion: null, completed_at: null }),
        run({ id: 4, name: "Riffle", app: { slug: "riffle-staging", name: "Riffle" }, output: { title: "Review first" } }),
      ],
      [status],
      { now: new Date("2026-12-01T10:01:00Z"), riffleSlug: "riffle-staging" },
    );
    expect(items.map((i) => i.name)).toEqual(["Riffle", "ci/legacy", "lint", "build"]);
    expect(items[0]).toMatchObject({ riffle: true, detail: "Review first" });
    expect(items.find((i) => i.name === "build")?.state).toBe("success");
    expect(items.find((i) => i.name === "lint")?.durationMs).toBe(60_000);
    expect(items.find((i) => i.name === "ci/legacy")?.durationMs).toBe(45_000);
    expect(summarise(items).overall).toBe("failure");
    expect(summarise([]).overall).toBe("none");
  });

  test("durations read like a person would say them", () => {
    expect(duration(null)).toBe("–");
    expect(duration(400)).toBe("<1s");
    expect(duration(45_000)).toBe("45s");
    expect(duration(192_000)).toBe("3m 12s");
    expect(duration(3_840_000)).toBe("1h 4m");
  });
});

describe("activity", () => {
  const id = "4f2c1a70-aaaa-bbbb-cccc-000000000001";
  const lines = [
    entry("2026-12-01T10:00:00.000Z", { time: "x", level: "INFO", msg: "webhook", service: "intake", delivery_id: id, event: "pull_request", result: "published", messages: 1, duration_ms: 42 }, { service: "intake" }),
    entry("2026-12-01T10:00:03.500Z", { level: "info", msg: "published", delivery_id: id, pr_number: 7, head_sha: "abcdef1234", miner_version: "9.1.0" }, { service: "pr-miner" }),
    entry("2026-12-01T10:00:04.000Z", { level: "info", msg: "scored", delivery_id: id, pr_number: 7, result: "ranked", rank_band: "review_first", model_version: "riffle-outcome-setup-g/7/new_repos" }, { service: "scorer" }),
    entry("2026-12-01T10:00:05.000Z", { level: "info", msg: "check run created", delivery_id: id, pr_number: 7, rank_band: "review_first" }, { service: "app-github" }),
    // the same delivery's line for another PR of a check suite: not this PR's
    entry("2026-12-01T10:00:04.100Z", { level: "info", msg: "scored", delivery_id: `${id}:8`, pr_number: 8, result: "ranked" }, { service: "scorer" }),
    { ts: ns("2026-12-01T10:00:06Z"), line: "not json", labels: {} },
  ];

  test("each service's line becomes a named step", () => {
    const s = lines.slice(0, 4).map((e) => parseLine(e, 7));
    expect(s.map((x) => x?.kind)).toEqual(["webhook", "mined", "scored", "check"]);
    expect(s[0]?.title).toBe("Webhook received and published");
    expect(s[0]?.detail).toBe("pull_request · 42 ms");
    expect(s[1]?.detail).toBe("abcdef1 · miner 9.1.0");
    expect(s[2]?.title).toBe("Scored and ranked");
    expect(s[3]?.title).toBe("Check run created on GitHub");
    expect(s[3]?.service).toBe("app-github");
  });

  test("errors and warnings keep their level; other PRs and non-JSON are dropped", () => {
    expect(parseLine(entry("2026-12-01T10:00:00Z", { level: "INFO", msg: "webhook", result: "publish_failed" }))?.level).toBe("error");
    expect(parseLine(entry("2026-12-01T10:00:00Z", { level: "warning", msg: "rate limited: redelivering" }))?.level).toBe("warning");
    expect(parseLine(lines[4], 7)).toBeNull();
    expect(parseLine(lines[5], 7)).toBeNull();
  });

  test("the timeline orders steps, times the gaps and dedupes overlapping lines", () => {
    const [t] = buildTimeline(new Map([[`${id}:7`, [...lines, lines[1]]]]), 7);
    expect(t.steps).toHaveLength(4);
    expect(t.steps.map((s) => s.sincePrevMs)).toEqual([null, 3500, 500, 1000]);
    expect(t.totalMs).toBe(5000);
  });

  test("the query uses intake's own id (without :pr) and fails soft", async () => {
    expect(baseDeliveryId(`${id}:7`)).toBe(id);
    expect(logql(`${id}:7`)).toBe(`{namespace=~"riffle-.*"} |= "${id}"`);
    expect(await queryActivity(undefined, [id])).toEqual({ ok: false, reason: "not_configured" });
    const down = (async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch;
    expect(await queryActivity("http://loki", [id], { fetch: down })).toEqual({ ok: false, reason: "unreachable" });
  });

  test("Loki's streams are read into steps; ids that are not delivery ids never reach the query", async () => {
    const urls: string[] = [];
    const f = (async (u: string) => {
      urls.push(u);
      return new Response(
        JSON.stringify({ status: "success", data: { result: [{ stream: { service: "scorer" }, values: [[lines[2].ts, lines[2].line]] }] } }),
      );
    }) as unknown as typeof fetch;
    const r = await queryActivity("http://loki:3100/", [`${id}:7`, `"} or {x="`], { fetch: f, prNumber: 7, now: new Date("2026-12-02T00:00:00Z") });
    expect(urls).toHaveLength(1);
    const u = new URL(urls[0]);
    expect(u.pathname).toBe("/loki/api/v1/query_range");
    expect(BigInt(u.searchParams.get("end")!) - BigInt(u.searchParams.get("start")!)).toBe(7n * 86400n * 1_000_000_000n);
    expect(r.ok && r.timelines[0].steps[0].title).toBe("Scored and ranked");
  });
});

describe("explain", () => {
  test("rank = p_clean + 0.6 x p_rework", () => {
    const t = rankTerms({ p_lands_clean: 0.5, p_lands_after_rework: 0.3 });
    expect(t?.reworkWeighted).toBeCloseTo(0.18);
    expect(t?.total).toBeCloseTo(0.68);
    expect(rankTerms({ p_lands_clean: null, p_lands_after_rework: 0.3 })).toBeNull();
  });

  test("bands follow the scorer: fewer than 20 peers is standard, then top 5% / 20%", () => {
    expect(bandContext(0.9, [0.1, 0.2]).band).toBe("standard");
    const peers = Array.from({ length: 100 }, (_, i) => i / 100);
    expect(bandContext(0.99, peers)).toMatchObject({ above: 0, band: "senior_recommended" });
    expect(bandContext(0.9, peers)).toMatchObject({ above: 9, band: "review_first" });
    expect(bandContext(0.5, peers).band).toBe("standard");
  });

  test("model versions say which model and bundle", () => {
    expect(parseModelVersion("riffle-outcome-setup-g/7/new_repos")).toEqual({ name: "riffle-outcome-setup-g", version: "7", bundle: "new_repos", scope: "global" });
    expect(parseModelVersion("riffle-outcome-acme-api/2/seen_repos")?.scope).toBe("repo");
    expect(parseModelVersion(null)).toBeNull();
  });
});
