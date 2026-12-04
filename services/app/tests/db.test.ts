import { describe, expect, test } from "bun:test";
import { isTenantId, withTenant } from "../lib/db";
import { openQueue, overview, prHistory } from "../lib/queries";
import { FakePool } from "./fake-db";

describe("withTenant", () => {
  test("runs the queries in one transaction with the tenant set for that transaction only", async () => {
    const pool = new FakePool(() => [{ n: 1 }]);
    const out = await withTenant("48213", (q) => q("SELECT 1 AS n"), { connector: pool });
    expect(out).toEqual([{ n: 1 }]);
    expect(pool.texts()).toEqual([
      "BEGIN",
      "SELECT set_config('app.tenant_id', $1, true)",
      "SELECT 1 AS n",
      "COMMIT",
    ]);
    // The tenant is a bind parameter, never spliced into the SQL.
    expect(pool.log[1].values).toEqual(["48213"]);
    expect(pool.released).toEqual([undefined]);
  });

  test("read-only transactions for the dashboard", async () => {
    const pool = new FakePool();
    await withTenant("7", async () => null, { connector: pool, readOnly: true });
    expect(pool.texts()[0]).toBe("BEGIN READ ONLY");
  });

  test("an error rolls back, discards the connection and is rethrown", async () => {
    const pool = new FakePool();
    const boom = new Error("boom");
    await expect(
      withTenant(
        "48213",
        async () => {
          throw boom;
        },
        { connector: pool },
      ),
    ).rejects.toBe(boom);
    expect(pool.texts()).toEqual(["BEGIN", "SELECT set_config('app.tenant_id', $1, true)", "ROLLBACK"]);
    expect(pool.released).toEqual([boom]);
  });

  test("a bad tenant id is refused before a connection is taken", async () => {
    const pool = new FakePool();
    for (const bad of ["", "0", "01", "abc", "1; DROP TABLE tenants", "123456789012345678901"]) {
      await expect(withTenant(bad, async () => null, { connector: pool })).rejects.toThrow("invalid tenant id");
    }
    expect(pool.connects).toBe(0);
  });

  test("tenant ids follow the contract", () => {
    expect(isTenantId("1")).toBe(true);
    expect(isTenantId("48213")).toBe(true);
    expect(isTenantId(48213)).toBe(false);
    expect(isTenantId(null)).toBe(false);
  });
});

describe("dashboard queries", () => {
  test("every query is tenant-scoped, read-only and filtered by the tenant for the index", async () => {
    const pool = new FakePool((text) => (text.includes("count(*)") ? [{ repos: "2", scores: "1" }] : []));
    await overview("48213", pool);
    await openQueue("48213", pool);
    await prHistory("48213", "acme-corp/payments", 12, pool);
    const begins = pool.texts().filter((t) => t.startsWith("BEGIN"));
    expect(begins).toEqual(["BEGIN READ ONLY", "BEGIN READ ONLY", "BEGIN READ ONLY"]);
    for (const r of pool.log.filter((r) => /score_results|tenants|repos/.test(r.text))) {
      expect(r.text).toContain("tenant_id = $1");
      expect(r.values?.[0]).toBe("48213");
    }
  });

  test("the queue takes the latest score per PR and leaves out PRs known to be closed", async () => {
    const pool = new FakePool();
    await openQueue("48213", pool);
    const sql = pool.log.find((r) => r.text.includes("score_results"))!.text;
    expect(sql).toContain("DISTINCT ON (s.repo, s.pr_number)");
    expect(sql).toContain("ORDER BY s.repo, s.pr_number, s.scored_at DESC");
    expect(sql).toContain('m."closed_at" IS NOT NULL');
  });

  test("overview reports a missing tenant row as null", async () => {
    const pool = new FakePool((text) => (text.includes("count(*)") ? [{ repos: "0", scores: "0" }] : []));
    expect(await overview("48213", pool)).toEqual({ tenant: null, repos: 0, scores: 0 });
  });
});
