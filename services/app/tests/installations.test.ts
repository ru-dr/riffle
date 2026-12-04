import { describe, expect, test } from "bun:test";
import { applyEvent, parseEvent, type InstallationEvent } from "../worker/installations";
import { handleBatch, type Received } from "../worker/pubsub";
import { FakePool } from "./fake-db";

const base: InstallationEvent = {
  delivery_id: "72d3162e-cc78-11e3-81ab-4c9367dc0958",
  tenant_id: "48213",
  event: "installation",
  action: "created",
  account_login: "acme-corp",
  account_type: "Organization",
  repositories_added: [
    { id: 1296269, full_name: "acme-corp/payments" },
    { id: 1296270, full_name: "acme-corp/web" },
  ],
  repositories_removed: [],
  received_at: "2026-12-03T10:00:00Z",
};

describe("parseEvent", () => {
  test("accepts a contract message", () => {
    expect(parseEvent(JSON.stringify(base))).toEqual(base);
  });
  test("refuses what the contract does not allow", () => {
    for (const bad of [
      { ...base, tenant_id: "0" },
      { ...base, action: "renamed" },
      { ...base, account_type: "Enterprise" },
      { ...base, repositories_added: [{ id: 0, full_name: "a/b" }] },
      { ...base, repositories_added: [{ id: 1, full_name: "not a repo" }] },
    ]) {
      expect(() => parseEvent(JSON.stringify(bad))).toThrow();
    }
    expect(() => parseEvent("{")).toThrow();
  });
});

describe("applyEvent", () => {
  test("created: tenant active and repos exactly the listed ones, in one tenant transaction", async () => {
    const pool = new FakePool();
    expect(await applyEvent(base, pool)).toBe("tenant_active");
    const t = pool.texts();
    expect(t[0]).toBe("BEGIN");
    expect(pool.log[1].values).toEqual(["48213"]);
    expect(t[2]).toStartWith("INSERT INTO tenants");
    expect(pool.log[2].values).toEqual(["48213", "acme-corp", "Organization", "active"]);
    expect(t[3]).toStartWith("DELETE FROM repos WHERE tenant_id = $1 AND NOT");
    expect(pool.log[3].values).toEqual(["48213", [1296269, 1296270]]);
    expect(t[4]).toStartWith("INSERT INTO repos");
    expect(pool.log[4].values).toEqual(["48213", [1296269, 1296270], ["acme-corp/payments", "acme-corp/web"]]);
    expect(t.at(-1)).toBe("COMMIT");
  });

  test("deleted: tenant marked deleting, nothing destroyed", async () => {
    const pool = new FakePool((text) => (text.startsWith("UPDATE") ? [{ tenant_id: "48213" }] : []));
    expect(await applyEvent({ ...base, action: "deleted", repositories_added: [] }, pool)).toBe("tenant_deleting");
    expect(pool.texts().some((t) => t.startsWith("DELETE"))).toBe(false);
    expect(pool.texts()[2]).toContain("SET status = 'deleting'");
  });

  test("deleted for an unknown installation changes nothing", async () => {
    const pool = new FakePool();
    expect(await applyEvent({ ...base, action: "deleted" }, pool)).toBe("tenant_unknown");
  });

  test("suspend, unsuspend and new permissions", async () => {
    for (const [action, status] of [
      ["suspend", "suspended"],
      ["unsuspend", "active"],
      ["new_permissions_accepted", null],
    ] as const) {
      const pool = new FakePool();
      await applyEvent({ ...base, action, repositories_added: [] }, pool);
      expect(pool.log[2].values?.[3]).toBe(status);
    }
  });

  test("repositories added and removed", async () => {
    const added = new FakePool();
    await applyEvent(
      { ...base, event: "installation_repositories", action: "added", repositories_added: [{ id: 5, full_name: "acme-corp/new" }] },
      added,
    );
    expect(added.texts()[3]).toStartWith("INSERT INTO repos");
    expect(added.texts().some((t) => t.startsWith("DELETE"))).toBe(false);

    const removed = new FakePool();
    await applyEvent(
      {
        ...base,
        event: "installation_repositories",
        action: "removed",
        repositories_added: [],
        repositories_removed: [{ id: 5, full_name: "acme-corp/new" }],
      },
      removed,
    );
    expect(removed.texts()[3]).toBe("DELETE FROM repos WHERE tenant_id = $1 AND repo_id = ANY($2::bigint[])");
    expect(removed.log[3].values).toEqual(["48213", [5]]);
  });
});

describe("handleBatch", () => {
  const msg = (ackId: string, key: string, body: string): Received => ({
    ackId,
    message: { messageId: ackId, orderingKey: key, data: Buffer.from(body).toString("base64") },
  });

  test("after a failure, later messages of the same installation are handed back; others go on", async () => {
    const handled: string[] = [];
    const out = await handleBatch(
      [msg("a1", "1", "ok"), msg("a2", "1", "fail"), msg("a3", "1", "ok"), msg("b1", "2", "ok")],
      async (body, m) => {
        if (body === "fail") throw new Error("x");
        handled.push(m.messageId);
      },
    );
    expect(handled).toEqual(["a1", "b1"]);
    expect(out).toEqual({ ack: ["a1", "b1"], nack: ["a2", "a3"] });
  });
});
