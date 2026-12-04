import { describe, expect, test } from "bun:test";
import { askExplainer, explainerConfig } from "../lib/explainer";

const CONFIG = { url: "http://explainer.riffle-serving.svc.cluster.local:8080", timeoutMs: 1000 };

function fakeFetch(status: number, body: unknown, seen: { url?: string; init?: RequestInit }[] = []) {
  return (async (url: string, init?: RequestInit) => {
    seen.push({ url, init });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
}

describe("explainerConfig", () => {
  test("the URL without a trailing slash, and a 120 s default timeout", () => {
    expect(explainerConfig({ EXPLAINER_URL: "http://x:8080/" } as unknown as NodeJS.ProcessEnv)).toEqual({
      url: "http://x:8080",
      timeoutMs: 120_000,
    });
    expect(explainerConfig({ EXPLAINER_TIMEOUT_SECONDS: "45" } as unknown as NodeJS.ProcessEnv)).toEqual({ url: null, timeoutMs: 45_000 });
    expect(explainerConfig({ EXPLAINER_TIMEOUT_SECONDS: "nope" } as unknown as NodeJS.ProcessEnv).timeoutMs).toBe(120_000);
  });
});

describe("askExplainer", () => {
  test("posts tenant, delivery and regenerate, and returns the summary", async () => {
    const seen: { url?: string; init?: RequestInit }[] = [];
    const r = await askExplainer(
      CONFIG,
      "48213",
      "d-1",
      true,
      fakeFetch(200, { summary: "Lands rarely.", checklist: ["Check tests", 3], model: "m", cached: false }, seen),
    );
    expect(r).toEqual({ ok: true, summary: "Lands rarely.", checklist: ["Check tests"], model: "m", cached: false });
    expect(seen[0].url).toBe(`${CONFIG.url}/explain`);
    expect(seen[0].init?.method).toBe("POST");
    expect(JSON.parse(String(seen[0].init?.body))).toEqual({ tenant_id: "48213", delivery_id: "d-1", regenerate: true });
  });

  test("the explainer's refusal comes back with its message", async () => {
    const r = await askExplainer(CONFIG, "48213", "d-1", false, fakeFetch(429, { error: "rate_limited", message: "Too many." }));
    expect(r).toEqual({ ok: false, error: "rate_limited", message: "Too many." });
  });

  test("a non-JSON error is still an error", async () => {
    const r = await askExplainer(CONFIG, "48213", "d-1", false, fakeFetch(502, "<html>bad gateway</html>"));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("http_502");
  });

  test("no URL: not set up, nothing fetched", async () => {
    const seen: { url?: string }[] = [];
    const r = await askExplainer({ url: null, timeoutMs: 1 }, "48213", "d-1", false, fakeFetch(200, {}, seen));
    expect(r.ok).toBe(false);
    expect(seen).toHaveLength(0);
  });

  test("a timeout says the summary may still appear; a network error says unreachable", async () => {
    const timeout = (async () => {
      throw new DOMException("timed out", "TimeoutError");
    }) as unknown as typeof fetch;
    const down = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    const t = await askExplainer(CONFIG, "48213", "d-1", false, timeout);
    const d = await askExplainer(CONFIG, "48213", "d-1", false, down);
    expect(t.ok || t.error).toBe("timeout");
    expect(d.ok || d.error).toBe("unreachable");
  });
});
