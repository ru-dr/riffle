// The query helper and the installation worker on a real Postgres with the real migrations, connected
// as a riffle_app login like the services in the cluster (row-level security on). Skipped unless
// APP_TEST_DATABASE_URL points at an empty database as an admin (its public schema is dropped):
//
//   docker run -d --name pg -e POSTGRES_PASSWORD=pw -p 5432:5432 postgres:17
//   APP_TEST_DATABASE_URL=postgresql://postgres:pw@localhost:5432/postgres bun test
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client, Pool } from "pg";
import { withTenant, type Connector } from "../lib/db";
import { openQueue, overview, prHistory, tenantPlan } from "../lib/queries";
import { applyEvent, type InstallationEvent } from "../worker/installations";

const URL_ = process.env.APP_TEST_DATABASE_URL;
const MIGRATIONS = join(import.meta.dir, "..", "..", "..", "infra", "db", "migrations");

describe.skipIf(!URL_)("on Postgres", () => {
  let pool: Pool;
  let db: Connector;
  let admin: Client;

  beforeAll(async () => {
    admin = new Client({ connectionString: URL_ });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
    await admin.query("DROP ROLE IF EXISTS app_test");
    for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
      await admin.query(readFileSync(join(MIGRATIONS, f), "utf8").split("-- migrate:down")[0].replace("-- migrate:up", ""));
    }
    await admin.query("CREATE ROLE app_test LOGIN PASSWORD 'pw' IN ROLE riffle_app");
    const u = new URL(URL_ as string);
    u.username = "app_test";
    u.password = "pw";
    pool = new Pool({ connectionString: u.toString(), max: 2 });
    db = pool as unknown as Connector;
  });

  afterAll(async () => {
    await pool?.end();
    await admin?.end();
  });

  const install = (tenant_id: string, login: string): InstallationEvent => ({
    delivery_id: `d-${tenant_id}`,
    tenant_id,
    event: "installation",
    action: "created",
    account_login: login,
    account_type: "Organization",
    repositories_added: [{ id: Number(tenant_id) * 10, full_name: `${login}/web` }],
    repositories_removed: [],
    received_at: "2026-12-03T10:00:00Z",
  });

  test("the worker registers installations under row-level security", async () => {
    expect((await overview("48213", db)).tenant).toBeNull();
    expect(await applyEvent(install("48213", "acme-corp"), db)).toBe("tenant_active");
    expect(await applyEvent(install("99", "other"), db)).toBe("tenant_active");
    expect(await applyEvent(install("48213", "acme-corp"), db)).toBe("tenant_active"); // idempotent
    const o = await overview("48213", db);
    expect(o.tenant?.account_login).toBe("acme-corp");
    expect(o.repos).toBe(1);
    expect(o.scores).toBe(0);
  });

  test("the queue: latest score per PR, own tenant only, closed PRs left out", async () => {
    const row = (d: string, tenant: string, pr: number, at: string, rank: number | null) =>
      admin.query(
        `INSERT INTO score_results (delivery_id, tenant_id, repo, pr_number, head_sha, rank_score, rank_band,
           model_version, rank_mode, unranked_reason, scored_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [d, tenant, tenant === "99" ? "other/web" : "acme-corp/web", pr, "a".repeat(40), rank,
         rank === null ? null : "standard", rank === null ? null : "m/1/new_repos", rank === null ? null : "merge_first",
         rank === null ? "model_unavailable" : null, at],
      );
    const now = Date.now();
    const ago = (h: number) => new Date(now - h * 3600_000).toISOString();
    await row("s1", "48213", 1, ago(3), 0.2);
    await row("s2", "48213", 1, ago(1), 0.8); // newer score of PR 1
    await row("s3", "48213", 2, ago(2), null); // unranked, still shown
    await row("s4", "48213", 3, ago(2), 0.5); // closed below
    await row("s5", "99", 1, ago(1), 0.9); // another tenant
    await admin.query(
      `INSERT INTO mined_prs ("tenant_id", "repo", "pr_number", "closed_at") VALUES ('48213', 'acme-corp/web', 3, now())`,
    );
    const q = await openQueue("48213", db);
    expect(q.map((s) => [s.pr_number, s.delivery_id]).sort()).toEqual([
      [1, "s2"],
      [2, "s3"],
    ]);
    expect((await prHistory("48213", "acme-corp/web", 1, db)).map((s) => s.delivery_id)).toEqual(["s2", "s1"]);
    expect(await prHistory("48213", "other/web", 1, db)).toEqual([]);
    expect((await openQueue("99", db)).map((s) => s.delivery_id)).toEqual(["s5"]);
  });

  test("plans: free by default, pro set by hand; the history window follows the plan", async () => {
    expect(await tenantPlan("48213", db)).toEqual({ plan: "free", max_repos: 5, history_days: 30 });
    expect((await overview("48213", db)).plan.plan).toBe("free");
    await admin.query(
      `INSERT INTO score_results (delivery_id, tenant_id, repo, pr_number, head_sha, unranked_reason, scored_at)
       VALUES ('old', '48213', 'acme-corp/web', 7, $1, 'plan_limit', now() - interval '40 days')`,
      ["b".repeat(40)],
    );
    expect(await prHistory("48213", "acme-corp/web", 7, db)).toEqual([]); // older than free's 30 days
    await admin.query("UPDATE tenants SET plan = 'pro' WHERE tenant_id = '48213'");
    try {
      expect(await tenantPlan("48213", db)).toEqual({ plan: "pro", max_repos: null, history_days: 365 });
      expect((await prHistory("48213", "acme-corp/web", 7, db)).map((s) => s.delivery_id)).toEqual(["old"]);
      await expect(admin.query("UPDATE tenants SET plan = 'gold' WHERE tenant_id = '48213'")).rejects.toThrow(/check/);
    } finally {
      await admin.query("UPDATE tenants SET plan = 'free' WHERE tenant_id = '48213'");
      await admin.query("DELETE FROM score_results WHERE delivery_id = 'old'");
    }
  });

  test("row-level security holds even if a query forgets its WHERE", async () => {
    const seen = await withTenant("48213", (q) => q<{ tenant_id: string }>("SELECT DISTINCT tenant_id FROM score_results"), {
      connector: db,
    });
    expect(seen).toEqual([{ tenant_id: "48213" }]);
  });

  test("the setting does not outlive the transaction on a pooled connection", async () => {
    await withTenant("48213", async () => null, { connector: db });
    const c = await pool.connect();
    try {
      const r = await c.query("SELECT count(*)::int AS n FROM score_results");
      expect(r.rows[0].n).toBe(0);
    } finally {
      c.release();
    }
  });

  test("dashboard transactions cannot write", async () => {
    await expect(
      withTenant("48213", (q) => q("DELETE FROM score_results"), { connector: db, readOnly: true }),
    ).rejects.toThrow(/read-only/);
  });

  test("uninstall marks the tenant deleting and keeps its rows", async () => {
    expect(await applyEvent({ ...install("48213", "acme-corp"), action: "deleted" }, db)).toBe("tenant_deleting");
    const o = await overview("48213", db);
    expect(o.tenant?.status).toBe("deleting");
    expect(o.scores).toBe(1);
    expect(await applyEvent(install("48213", "acme-corp"), db)).toBe("tenant_active"); // reinstall cancels it
  });
});
