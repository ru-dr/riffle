// The live queue: the trigger's payload as the server reads it, the hub's per-tenant fan-out, and the client reducer.
import { describe, expect, test } from "bun:test";
import { Hub, parseQueueEvent, QUEUE_CHANNEL, sse, type Source } from "../lib/live";
import { hasUpdates, initialLive, liveReducer, MAX_ATTEMPTS, reconnectDelay, updates, updatesLabel, type LiveAction, type LiveState } from "../lib/live-reducer";

describe("parseQueueEvent", () => {
  test("reads the trigger's payload", () => {
    expect(parseQueueEvent('{"tenant":"48213","repo":"acme-corp/web","pr":12,"kind":"scored"}')).toEqual({ tenant: "48213", repo: "acme-corp/web", pr: 12, kind: "scored" });
    expect(parseQueueEvent('{"tenant":48213,"repo":"a/b","pr":1,"kind":"closed"}')?.tenant).toBe("48213");
  });
  test("refuses anything else", () => {
    for (const bad of [
      null,
      "",
      "not json",
      '{"tenant":"x","repo":"a/b","pr":1,"kind":"scored"}',
      '{"tenant":"1","repo":"no-slash","pr":1,"kind":"scored"}',
      '{"tenant":"1","repo":"a/b","pr":0,"kind":"scored"}',
      '{"tenant":"1","repo":"a/b","pr":1.5,"kind":"scored"}',
      '{"tenant":"1","repo":"a/b","pr":1,"kind":"merged"}',
      '{"tenant":"1","repo":"a/b","pr":1,"kind":"scored","title":"' + "x".repeat(2000) + '"}',
    ])
      expect(parseQueueEvent(bad)).toBeNull();
  });
});

class FakeSource implements Source {
  handlers: Record<string, ((x: never) => void)[]> = {};
  queries: string[] = [];
  ended = false;
  constructor(private fail = false) {}
  async connect() {
    if (this.fail) throw new Error("down");
  }
  async query(text: string) {
    this.queries.push(text);
  }
  on(event: string, fn: (x: never) => void) {
    (this.handlers[event] ??= []).push(fn);
    return this;
  }
  async end() {
    this.ended = true;
  }
  notify(payload: string, channel = QUEUE_CHANNEL) {
    for (const fn of this.handlers.notification ?? []) fn({ channel, payload } as never);
  }
  drop() {
    for (const fn of this.handlers.error ?? []) fn(new Error("lost") as never);
  }
}

const ev = (tenant: string, pr = 1) => JSON.stringify({ tenant, repo: "acme-corp/web", pr, kind: "scored" });

describe("Hub", () => {
  test("one connection, events only to the tenant they name", async () => {
    const made: FakeSource[] = [];
    const hub = new Hub(() => {
      const s = new FakeSource();
      made.push(s);
      return s;
    });
    const a: unknown[] = [];
    const b: unknown[] = [];
    const sa = await hub.subscribe("111", (e) => a.push(e));
    const sb = await hub.subscribe("222", (e) => b.push(e));
    expect(sa.ok && sb.ok).toBe(true);
    expect(made.length).toBe(1);
    expect(made[0].queries).toEqual([`LISTEN ${QUEUE_CHANNEL}`]);
    made[0].notify(ev("111", 7));
    made[0].notify(ev("333"));
    made[0].notify(ev("222"), "other_channel");
    made[0].notify("garbage");
    expect(a).toEqual([{ tenant: "111", repo: "acme-corp/web", pr: 7, kind: "scored" }]);
    expect(b).toEqual([]);
    sa.unsubscribe();
    expect(made[0].ended).toBe(false);
    sb.unsubscribe();
    expect(made[0].ended).toBe(true);
    expect(hub.count()).toBe(0);
  });

  test("a subscriber that throws does not stop the others", async () => {
    const src = new FakeSource();
    const hub = new Hub(() => src);
    const got: unknown[] = [];
    await hub.subscribe("111", () => {
      throw new Error("closed stream");
    });
    await hub.subscribe("111", (e) => got.push(e));
    src.notify(ev("111"));
    expect(got.length).toBe(1);
  });

  test("down: subscribe says so; a lost connection reconnects and asks for a resync", async () => {
    const down = new Hub(() => new FakeSource(true), () => 60_000);
    const s = await down.subscribe("111", () => {});
    expect(s.ok).toBe(false);
    s.unsubscribe();

    const made: FakeSource[] = [];
    const hub = new Hub(() => {
      const f = new FakeSource();
      made.push(f);
      return f;
    }, () => 1);
    const got: unknown[] = [];
    await hub.subscribe("111", (e) => got.push(e));
    made[0].drop();
    await new Promise((r) => setTimeout(r, 20));
    expect(made.length).toBe(2);
    expect(got).toEqual([{ kind: "resync" }]);
    made[1].notify(ev("111"));
    expect(got.length).toBe(2);
  });

  test("an invalid tenant id is refused", async () => {
    const hub = new Hub(() => new FakeSource());
    await expect(hub.subscribe("x; DROP", () => {})).rejects.toThrow();
  });

  test("sse frames", () => {
    expect(sse("queue", { pr: 1 })).toBe('event: queue\ndata: {"pr":1}\n\n');
  });
});

describe("liveReducer", () => {
  const run = (...as: LiveAction[]) => as.reduce(liveReducer, initialLive);

  test("counts distinct PRs, latest kind wins, refresh clears", () => {
    const s = run(
      { type: "open" },
      { type: "event", repo: "a/b", pr: 1, kind: "opened" },
      { type: "event", repo: "a/b", pr: 1, kind: "scored" },
      { type: "event", repo: "a/b", pr: 2, kind: "closed" },
    );
    expect(updates(s)).toBe(2);
    expect(s.changed["a/b#1"]).toBe("scored");
    expect(updatesLabel(s)).toBe("2 updates");
    const r = liveReducer(s, { type: "refreshed" });
    expect(hasUpdates(r)).toBe(false);
    expect(r.transport).toBe("live");
  });

  test("falls back to polling after repeated failures; the poll's count shows", () => {
    let s: LiveState = initialLive;
    for (let i = 0; i < MAX_ATTEMPTS - 1; i++) s = liveReducer(s, { type: "error" });
    expect(s.transport).toBe("connecting");
    s = liveReducer(s, { type: "error" });
    expect(s.transport).toBe("polling");
    s = liveReducer(s, { type: "polled", n: 1 });
    expect(updatesLabel(s)).toBe("1 update");
    s = liveReducer(s, { type: "hidden" });
    expect(s.transport).toBe("paused");
    expect(liveReducer(s, { type: "visible" }).transport).toBe("polling");
  });

  test("an opened stream resets the attempts; a resync shows a pill without a count", () => {
    const s = run({ type: "error" }, { type: "open" }, { type: "resync" });
    expect(s.attempts).toBe(0);
    expect(hasUpdates(s)).toBe(true);
    expect(updatesLabel(s)).toBe("Updates");
  });

  test("reconnect backoff grows and caps", () => {
    expect(reconnectDelay(0, () => 0)).toBe(1000);
    expect(reconnectDelay(3, () => 0)).toBe(8000);
    expect(reconnectDelay(10, () => 0)).toBe(30000);
    expect(reconnectDelay(10, () => 1)).toBe(36000);
  });
});
