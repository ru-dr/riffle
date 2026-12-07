// The Settings page's model and authorization (ADR 0036): the bounds and defaults against the
// org_config contract, the form's checks, the document stored, the preview, who may save, and the
// statements a save runs. The same writes on a real Postgres are in postgres.test.ts.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../lib/github";
import { canAdminister, readMode, readSettingsPage, writeSettings } from "../lib/settings";
import {
  BOUNDS,
  DEFAULTS,
  fromOrgConfig,
  mergeOrgConfig,
  ORG_CONFIG_VERSION,
  parseForm,
  prCommentFrom,
  PR_COMMENT_DEFAULTS,
  COMMENT_BANDS,
  preview,
  rankScore,
  RANKING_MODES,
  DEFAULT_RIFFLE_MODE,
  RIFFLE_MODES,
  riffleModeOf,
  toOrgConfig,
  type PreviewPr,
  type PreviewRepo,
} from "../lib/settings-model";
import type { Installation } from "../lib/session";
import { FakePool } from "./fake-db";

const SCHEMA = JSON.parse(
  readFileSync(join(import.meta.dir, "..", "..", "..", "contracts", "org_config.schema.json"), "utf8"),
);

describe("the org_config contract is the source of truth", () => {
  const p = SCHEMA.properties;
  const rb = p.rank_bands.properties;
  test("modes, defaults and bounds match the schema", () => {
    expect(SCHEMA["x-riffle-version"]).toBe(ORG_CONFIG_VERSION);
    expect(RANKING_MODES).toEqual(p.ranking.properties.mode.enum);
    expect(DEFAULTS.mode).toBe(p.ranking.properties.mode.default);
    expect(RIFFLE_MODES).toEqual(p.mode.enum);
    expect(DEFAULT_RIFFLE_MODE).toBe(p.mode.default);
    expect(DEFAULTS.seniorTop).toBe(rb.percentile.properties.senior_recommended_top_fraction.default);
    expect(DEFAULTS.reviewTop).toBe(rb.percentile.properties.review_first_top_fraction.default);
    expect(DEFAULTS.minScored).toBe(rb.min_scored_prs.default);
    expect(BOUNDS.minScored).toEqual({ min: rb.min_scored_prs.minimum, max: rb.min_scored_prs.maximum });
    for (const k of ["senior_recommended_top_fraction", "review_first_top_fraction"]) {
      expect(BOUNDS.fraction).toEqual({ min: rb.percentile.properties[k].minimum, max: rb.percentile.properties[k].maximum });
    }
  });

  test("the stored document uses only schema keys and round-trips", () => {
    const doc = toOrgConfig({ mode: "risk_first", seniorTop: 0.1, reviewTop: 0.25, minScored: 40 });
    expect(doc.schema_version).toMatch(new RegExp(SCHEMA.properties.schema_version.pattern));
    for (const k of Object.keys(doc)) expect(Object.keys(p)).toContain(k);
    for (const k of Object.keys(doc.rank_bands)) expect(Object.keys(rb)).toContain(k);
    expect(fromOrgConfig(doc)).toEqual({ mode: "risk_first", seniorTop: 0.1, reviewTop: 0.25, minScored: 40 });
  });

  test("a stored document the scorer would refuse reads as the defaults, key by key", () => {
    expect(fromOrgConfig(null)).toEqual(DEFAULTS);
    expect(fromOrgConfig({ ranking: { mode: "custom" } })).toEqual(DEFAULTS);
    expect(fromOrgConfig({ rank_bands: { min_scored_prs: 2 } }).minScored).toBe(20);
    expect(
      fromOrgConfig({ rank_bands: { percentile: { senior_recommended_top_fraction: 0.5, review_first_top_fraction: 0.2 } } }),
    ).toEqual(DEFAULTS);
  });
});

function form(fields: Record<string, string | string[]>) {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) for (const x of Array.isArray(v) ? v : [v]) f.append(k, x);
  return f;
}

const OK = { mode: "merge_first", senior_top_pct: "5", review_top_pct: "20", min_scored: "20" };

describe("the PR comment setting (pr_output)", () => {
  const po = SCHEMA.properties.pr_output.properties;
  test("defaults match the schema: off, review first and senior", () => {
    expect(PR_COMMENT_DEFAULTS.enabled).toBe(po.post_comment.default);
    expect([...PR_COMMENT_DEFAULTS.bands].sort()).toEqual([...po.bands_with_comment.default].sort());
    expect([...COMMENT_BANDS].sort()).toEqual([...SCHEMA.$defs.band.enum].sort());
  });

  test("read from the stored document, off when missing or invalid", () => {
    expect(prCommentFrom(null)).toEqual(PR_COMMENT_DEFAULTS);
    expect(prCommentFrom({ pr_output: { post_comment: true } })).toEqual({ enabled: true, bands: PR_COMMENT_DEFAULTS.bands });
    expect(prCommentFrom({ pr_output: { post_comment: true, bands_with_comment: ["standard"] } })).toEqual({ enabled: true, bands: ["standard"] });
    expect(prCommentFrom({ pr_output: { post_comment: true, bands_with_comment: ["nope"] } }).enabled).toBe(false);
    expect(prCommentFrom({ pr_output: { post_comment: "yes" } }).enabled).toBe(false);
  });

  test("parsed only when the form showed the section", () => {
    const none = parseForm(form(OK));
    expect(none.ok && none.value.prComment).toBeUndefined();
    const on = parseForm(form({ ...OK, pr_comment_shown: "1", pr_comment: "on", pr_comment_band: ["standard", "senior_recommended"] }));
    expect(on.ok && on.value.prComment).toEqual({ enabled: true, bands: ["senior_recommended", "standard"] });
    const off = parseForm(form({ ...OK, pr_comment_shown: "1", pr_comment_band: ["review_first"] }));
    expect(off.ok && off.value.prComment).toEqual({ enabled: false, bands: ["review_first"] });
  });

  test.each([
    [{ pr_comment_shown: "1", pr_comment: "on" }],
    [{ pr_comment_shown: "1", pr_comment_band: ["nope"] }],
  ] as [Record<string, string | string[]>][])("%p is refused", (bad) => {
    const r = parseForm(form({ ...OK, ...bad }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(Object.keys(r.errors)).toContain("pr_comment");
  });

  test("a save writes pr_output and keeps the other keys; without the section it is left alone", async () => {
    const stored = { pr_output: { collapse: false, post_comment: true, bands_with_comment: ["standard"] } };
    const pool = (doc: unknown) =>
      new FakePool((t) =>
        t.includes("FROM tenants") ? [{ "?column?": 1 }] : t.includes("SELECT config, rules FROM tenant_settings") ? [{ config: doc, rules: null }] : [],
      );
    const base = { settings: DEFAULTS, aiReview: false, reposShown: [], reposOn: [] };
    const p1 = pool(stored);
    await writeSettings("48213", { ...base, prComment: { enabled: false, bands: ["review_first"] } }, "octocat", p1);
    const w1 = JSON.parse(p1.log.find((r) => r.text.includes("INSERT INTO tenant_settings"))!.values?.[1] as string);
    expect(w1.pr_output).toEqual({ collapse: false, post_comment: false, bands_with_comment: ["review_first"] });
    const p2 = pool(stored);
    await writeSettings("48213", base, "octocat", p2);
    const w2 = JSON.parse(p2.log.find((r) => r.text.includes("INSERT INTO tenant_settings"))!.values?.[1] as string);
    expect(w2.pr_output).toEqual(stored.pr_output);
  });
});

describe("the form is checked on the server", () => {
  test("a valid form becomes settings; percents become fractions", () => {
    const r = parseForm(form({ ...OK, senior_top_pct: "2.5", ai_review: "on", repo_shown: ["11", "12"], repo_on: ["12"] }));
    expect(r).toEqual({
      ok: true,
      value: {
        settings: { mode: "merge_first", seniorTop: 0.025, reviewTop: 0.2, minScored: 20 },
        aiReview: true,
        reposShown: [11, 12],
        reposOn: [12],
      },
    });
  });

  test("an unchecked switch is off", () => {
    const r = parseForm(form(OK));
    expect(r.ok && r.value.aiReview).toBe(false);
  });

  test.each([
    [{ mode: "custom" }, "mode"],
    [{ mode: "" }, "mode"],
    [{ senior_top_pct: "-1" }, "senior_top"],
    [{ review_top_pct: "101" }, "review_top"],
    [{ review_top_pct: "abc" }, "review_top"],
    [{ senior_top_pct: "30", review_top_pct: "20" }, "senior_top"],
    [{ min_scored: "4" }, "min_scored"],
    [{ min_scored: "501" }, "min_scored"],
    [{ min_scored: "20.5" }, "min_scored"],
    [{ repo_shown: ["1"], repo_on: ["2"] }, "repos"],
    [{ repo_shown: ["x"] }, "repos"],
    [{ repo_shown: ["-3"] }, "repos"],
  ] as [Record<string, string | string[]>, string][])("%p is refused (%s)", (bad, field) => {
    const r = parseForm(form({ ...OK, ...bad }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(Object.keys(r.errors)).toContain(field);
  });
});

describe("the account's mode (org_config mode)", () => {
  test("is read from the stored document; missing or unknown is active, as the scorer reads it", () => {
    for (const m of RIFFLE_MODES) expect(riffleModeOf({ mode: m })).toBe(m);
    for (const bad of [null, undefined, {}, { mode: "paused" }, { mode: 1 }, "shadow"]) expect(riffleModeOf(bad)).toBe("active");
  });

  test.each(RIFFLE_MODES)("the form's %s is accepted", (m) => {
    const r = parseForm(form({ ...OK, riffle_mode: m }));
    expect(r.ok && r.value.riffleMode).toBe(m);
  });

  test("a form without it keeps the stored mode; an unknown one is refused", () => {
    const r = parseForm(form(OK));
    expect(r.ok && "riffleMode" in r.value).toBe(false);
    const bad = parseForm(form({ ...OK, riffle_mode: "paused" }));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(Object.keys(bad.errors)).toEqual(["riffle_mode"]);
  });

  test("is saved as the top-level mode, and kept when the form does not send it", async () => {
    const stored = { ...toOrgConfig(DEFAULTS), mode: "off" };
    const pool = () =>
      new FakePool((t) =>
        t.includes("FROM tenants") ? [{ "?column?": 1 }] : t.includes("SELECT config, rules FROM tenant_settings") ? [{ config: stored, rules: null }] : [],
      );
    const settings = { mode: "merge_first" as const, seniorTop: 0.05, reviewTop: 0.2, minScored: 20 };
    const written = async (riffleMode?: "active" | "shadow" | "off") => {
      const db = pool();
      await writeSettings("48213", { settings, riffleMode, aiReview: false, reposShown: [], reposOn: [] }, "octocat", db);
      return JSON.parse(db.log.find((r) => r.text.includes("INSERT INTO tenant_settings"))!.values?.[1] as string);
    };
    expect((await written("shadow")).mode).toBe("shadow");
    expect((await written()).mode).toBe("off");
    const doc = await written("active");
    expect(doc.mode).toBe("active");
    for (const k of Object.keys(doc)) expect(Object.keys(SCHEMA.properties)).toContain(k);
  });

  test("readMode reads the stored document as the tenant, and a failed read is active", async () => {
    const pool = new FakePool((t) => (t.includes("FROM tenant_settings") ? [{ config: { mode: "shadow" } }] : []));
    expect(await readMode("48213", pool)).toBe("shadow");
    expect(pool.texts()[0]).toBe("BEGIN READ ONLY");
    expect(await readMode("48213", new FakePool())).toBe("active");
    const broken = new FakePool(() => {
      throw new Error("db down");
    });
    expect(await readMode("48213", broken)).toBe("active");
  });
});

describe("the preview restates the scorer", () => {
  const repos: PreviewRepo[] = [
    { repo_id: 1, full_name: "acme/web", enabled: true, added_at: "2026-01-01T00:00:00Z", first_ranked_at: null },
    { repo_id: 2, full_name: "acme/api", enabled: true, added_at: "2026-01-02T00:00:00Z", first_ranked_at: null },
  ];
  // 30 PRs in acme/web with clean 0.00..0.29; the 3 highest are open.
  const prs: PreviewPr[] = Array.from({ length: 30 }, (_, i) => ({
    repo: "acme/web",
    pr_number: i + 1,
    p_lands_clean: i / 100,
    p_lands_after_rework: 0,
    p_label_bad: 0.5 - i / 100,
    open: i >= 27,
  }));
  const on = new Set([1, 2]);

  test("rank by mode, as ranking.py", () => {
    expect(rankScore("merge_first", 0.5, 0.3, 0.9)).toBeCloseTo(0.68);
    expect(rankScore("risk_first", 0.5, 0.3, 0.25)).toBeCloseTo(0.2);
    expect(rankScore("risk_first", 0.5, 0.3, null)).toBeCloseTo(0.68);
  });

  test("bands with the defaults and with wider cut-offs", () => {
    expect(preview(prs, DEFAULTS, repos, on, null)).toEqual({
      counts: { senior_recommended: 2, review_first: 1, standard: 0, repo_disabled: 0, plan_limit: 0 },
      open: 3,
      reposBelowMinimum: 0,
    });
    const strict = preview(prs, { ...DEFAULTS, seniorTop: 0.01, reviewTop: 0.05 }, repos, on, null);
    expect(strict.counts).toMatchObject({ senior_recommended: 1, review_first: 1, standard: 1 });
  });

  test("the minimum keeps a small repository standard", () => {
    const pv = preview(prs, { ...DEFAULTS, minScored: 50 }, repos, on, null);
    expect(pv.counts.standard).toBe(3);
    expect(pv.reposBelowMinimum).toBe(1);
  });

  test("risk_first reverses this repository's order", () => {
    const pv = preview(prs, { ...DEFAULTS, mode: "risk_first" }, repos, on, null);
    expect(pv.counts.senior_recommended).toBe(0); // the open PRs are the least risky here
  });

  test("a repository turned off, or outside the plan, is counted unranked", () => {
    expect(preview(prs, DEFAULTS, repos, new Set([2]), null).counts.repo_disabled).toBe(3);
    // free with 1 repository: acme/web was added first, so it is ranked; turned off, api takes its place
    expect(preview(prs, DEFAULTS, repos, on, 1).counts.plan_limit).toBe(0);
    const late = repos.map((r) => ({ ...r, added_at: r.repo_id === 1 ? "2026-02-01T00:00:00Z" : r.added_at }));
    expect(preview(prs, DEFAULTS, late, on, 1).counts.plan_limit).toBe(3);
    // a repository that had a PR ranked first keeps its place, whatever was added earlier
    const ranked = late.map((r) => ({ ...r, first_ranked_at: r.repo_id === 1 ? "2026-03-01T00:00:00Z" : null }));
    expect(preview(prs, DEFAULTS, ranked, on, 1).counts.plan_limit).toBe(0);
  });
});

describe("who may save", () => {
  const c = config({ GITHUB_API_URL: "https://api.example" } as never);
  const session = { token: "tok", user: { id: 1, login: "Octocat" } };
  const org: Installation = { id: "48213", account_login: "acme-corp", account_type: "Organization" };
  const user: Installation = { id: "7", account_login: "octocat", account_type: "User" };

  const fake = (status: number, body: unknown = {}) => {
    const calls: { url: string; auth: string }[] = [];
    const f = (async (url: string, init: RequestInit) => {
      calls.push({ url, auth: (init.headers as Record<string, string>).Authorization });
      return new Response(JSON.stringify(body), { status });
    }) as unknown as typeof fetch;
    return { f, calls };
  };

  test("a personal account: only its owner, without asking GitHub", async () => {
    const { f, calls } = fake(500);
    expect(await canAdminister(c, session, user, f)).toEqual({ admin: true, as: "owner" });
    expect(await canAdminister(c, { ...session, user: { id: 2, login: "someone" } }, user, f)).toEqual({ admin: false, why: "not_owner" });
    expect(calls).toEqual([]);
  });

  test("an organisation: GitHub must say active admin, asked with the user's own token", async () => {
    const admin = fake(200, { state: "active", role: "admin" });
    expect(await canAdminister(c, session, org, admin.f)).toEqual({ admin: true, as: "org_admin" });
    expect(admin.calls).toEqual([{ url: "https://api.example/user/memberships/orgs/acme-corp", auth: "Bearer tok" }]);
    expect((await canAdminister(c, session, org, fake(200, { state: "active", role: "member" }).f)).admin).toBe(false);
    expect((await canAdminister(c, session, org, fake(200, { state: "pending", role: "admin" }).f)).admin).toBe(false);
    expect(await canAdminister(c, session, org, fake(404).f)).toEqual({ admin: false, why: "not_admin" });
  });

  test("when GitHub cannot be asked, nobody is let in", async () => {
    expect(await canAdminister(c, session, org, fake(403).f)).toEqual({ admin: false, why: "unverified" });
    expect(await canAdminister(c, session, org, fake(502).f)).toEqual({ admin: false, why: "unverified" });
    const throws = (async () => {
      throw new Error("network");
    }) as unknown as typeof fetch;
    expect(await canAdminister(c, session, org, throws)).toEqual({ admin: false, why: "unverified" });
  });
});

describe("saving", () => {
  const input = {
    settings: { mode: "risk_first" as const, seniorTop: 0.1, reviewTop: 0.3, minScored: 30 },
    aiReview: true,
    reposShown: [11, 12],
    reposOn: [12],
  };

  test("one transaction as the tenant: settings, AI switch and the listed repositories", async () => {
    const pool = new FakePool((t) => (t.includes("FROM tenants") ? [{ "?column?": 1 }] : []));
    expect(await writeSettings("48213", input, "octocat", pool)).toBe("saved");
    const texts = pool.texts();
    expect(texts[0]).toBe("BEGIN"); // a write: not read-only
    expect(texts[1]).toContain("set_config('app.tenant_id'");
    expect(texts.at(-1)).toBe("COMMIT");
    const upsert = pool.log.find((r) => r.text.includes("INSERT INTO tenant_settings"))!;
    expect(upsert.values?.[0]).toBe("48213");
    expect(JSON.parse(upsert.values?.[1] as string)).toEqual(toOrgConfig(input.settings));
    expect(upsert.values?.[2]).toBeNull(); // no rules stored, none edited: still none
    expect(upsert.values?.[3]).toBe("octocat");
    const repos = pool.log.find((r) => r.text.includes("UPDATE repos"))!;
    expect(repos.values).toEqual(["48213", [11, 12], [12]]);
    for (const r of pool.log.filter((r) => /UPDATE tenants|UPDATE repos/.test(r.text)))
      expect(r.text).toContain("tenant_id = $1");
  });

  test("a save merges into the stored document: monitoring and unknown keys survive", async () => {
    const stored = {
      schema_version: "5.0",
      ranking: { mode: "merge_first" },
      rank_bands: { percentile: { senior_recommended_top_fraction: 0.05, review_first_top_fraction: 0.2 }, min_scored_prs: 20, later_key: 7 },
      monitoring: { drift: { enabled: true, threshold: 0.2 } },
      added_later: ["x"],
    };
    const pool = new FakePool((t) =>
      t.includes("FROM tenants") ? [{ "?column?": 1 }] : t.includes("SELECT config, rules FROM tenant_settings") ? [{ config: stored, rules: { model: { per_repo_layer: {} } } }] : [],
    );
    expect(await writeSettings("48213", input, "octocat", pool)).toBe("saved");
    const upsert = pool.log.find((r) => r.text.includes("INSERT INTO tenant_settings"))!;
    const written = JSON.parse(upsert.values?.[1] as string);
    const edited = toOrgConfig(input.settings);
    expect(written).toEqual({
      ...stored,
      ...edited,
      rank_bands: { ...edited.rank_bands, later_key: 7 },
    });
    expect(written.monitoring).toEqual(stored.monitoring);
    // The Model section was not sent: the stored org_rules document is written back as it was.
    expect(JSON.parse(upsert.values?.[2] as string)).toEqual({ model: { per_repo_layer: {} } });
  });

  test("mergeOrgConfig starts from an empty document when nothing usable is stored", () => {
    for (const bad of [null, undefined, [], "x", 3]) expect(mergeOrgConfig(bad, DEFAULTS)).toEqual(toOrgConfig(DEFAULTS) as never);
  });

  test("nothing is written before the installation is registered", async () => {
    const pool = new FakePool();
    expect(await writeSettings("48213", input, "octocat", pool)).toBe("not_registered");
    expect(pool.texts().some((t) => t.includes("INSERT INTO tenant_settings"))).toBe(false);
  });

  test("a malformed tenant id is refused before a connection is taken", async () => {
    const pool = new FakePool();
    await expect(writeSettings("1 OR 1=1", input, "octocat", pool)).rejects.toThrow(/invalid tenant id/);
    expect(pool.connects).toBe(0);
  });

  test("the page reads in one read-only transaction", async () => {
    const pool = new FakePool();
    const page = await readSettingsPage("48213", pool);
    expect(page).toEqual({
      registered: false,
      stored: { settings: DEFAULTS, riffleMode: "active", saved: false, updated_at: null, updated_by: null },
      aiReview: false,
      prComment: PR_COMMENT_DEFAULTS,
      repos: [],
      prs: [],
    });
    expect(pool.texts()[0]).toBe("BEGIN READ ONLY");
  });
});
