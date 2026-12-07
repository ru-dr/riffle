// External enrichment: defaults and bounds against the org_rules contract, form checks, and the key stored only
// encrypted, never read back.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ENRICHMENT_BOUNDS,
  ENRICHMENT_DEFAULTS,
  enrichmentFromStored,
  mergeEnrichment,
  parseEnrichment,
  toEnrichmentDoc,
  type EnrichmentInput,
} from "../lib/enrichment";
import { readEnrichment, secretContext, writeEnrichment, type Kms } from "../lib/enrichment-store";
import { mergeOrgRules, MODEL_DEFAULTS, ORG_RULES_VERSION } from "../lib/model-settings";
import { FakePool } from "./fake-db";

const RULES = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "..", "contracts", "org_rules.schema.json"), "utf8"));
const E = RULES.properties.model.properties.enrichment;

const input = (o: Partial<EnrichmentInput> = {}): EnrichmentInput => ({
  enabled: true,
  provider: "own",
  endpoint: "https://llm.example.com/v1",
  model: "m",
  timeoutSeconds: "60",
  maxConcurrent: "2",
  apiKey: "",
  removeKey: false,
  ...o,
});

describe("the contract", () => {
  test("defaults and bounds are the schema's", () => {
    const P = E.properties;
    expect(RULES["x-riffle-version"]).toBe(ORG_RULES_VERSION);
    expect(Object.keys(toEnrichmentDoc(ENRICHMENT_DEFAULTS)).sort()).toEqual(Object.keys(P).sort());
    for (const [k, v] of Object.entries(toEnrichmentDoc(ENRICHMENT_DEFAULTS))) expect(v).toEqual(P[k].default);
    expect(ENRICHMENT_BOUNDS.timeoutSeconds).toEqual({ min: P.llm_timeout_seconds.minimum, max: P.llm_timeout_seconds.maximum });
    expect(ENRICHMENT_BOUNDS.maxConcurrent).toEqual({ min: P.llm_max_concurrent.minimum, max: P.llm_max_concurrent.maximum });
    expect(JSON.stringify(E)).not.toContain("api_key"); // credentials are never part of the rules
  });

  test("anything unreadable is off; other keys survive both merges", () => {
    expect(enrichmentFromStored({ model: { enrichment: { enabled: "yes" } } }).enabled).toBe(false);
    const on = { ...ENRICHMENT_DEFAULTS, enabled: true };
    const doc = mergeEnrichment({ level: "org", model: { lifecycle: { future: 1 } } }, on) as any;
    expect(doc.level).toBe("org");
    expect(doc.model.lifecycle.future).toBe(1);
    expect(enrichmentFromStored(doc)).toEqual(on);
    expect(enrichmentFromStored(mergeOrgRules(doc, MODEL_DEFAULTS.lifecycle)).enabled).toBe(true);
  });
});

describe("the form", () => {
  test("an own endpoint needs a URL, a model and a key", () => {
    const r = parseEnrichment(input({ endpoint: "http://x", model: "" }), false);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(Object.keys(r.errors).sort()).toEqual(["api_key", "endpoint", "model"]);
    expect(parseEnrichment(input({ endpoint: "https://k:s@x.com/v1", apiKey: "sk-12345678" }), false).ok).toBe(false);
    expect(parseEnrichment(input(), true).ok).toBe(true); // the stored key is kept
    expect(parseEnrichment(input({ removeKey: true }), true).ok).toBe(false);
  });

  test("an own endpoint must be complete with enrichment off too: Ask AI uses it", () => {
    const r = parseEnrichment(input({ enabled: false, endpoint: "", model: "" }), false);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(Object.keys(r.errors).sort()).toEqual(["api_key", "endpoint", "model"]);
    expect(parseEnrichment(input({ enabled: false, provider: "hosted", endpoint: "", model: "" }), false).ok).toBe(true);
  });

  test("hosted needs nothing; bounds are checked", () => {
    expect(parseEnrichment(input({ provider: "hosted", endpoint: "", model: "" }), false).ok).toBe(true);
    expect(parseEnrichment(input({ provider: "hosted", timeoutSeconds: "1" }), false).ok).toBe(false);
    expect(parseEnrichment(input({ provider: "x" }), false).ok).toBe(false);
  });
});

describe("storage", () => {
  test("the key is encrypted for its tenant and name, and only whether one is set is read back", async () => {
    const seen: string[] = [];
    const kms: Kms = {
      async encrypt(plain, aad) {
        seen.push(aad);
        return { kekName: "projects/p/locations/l/keyRings/r/cryptoKeys/k", ciphertext: Buffer.from(`sealed:${plain.length}`) };
      },
    };
    const p = new FakePool((t) => (t.includes("FROM tenants") ? [{ "?column?": 1 }] : []));
    const out = await writeEnrichment("48213", { ...ENRICHMENT_DEFAULTS, enabled: true, provider: "own" }, { set: "sk-secret-1", remove: false }, "octocat", kms, p);
    expect(out).toBe("saved");
    expect(seen).toEqual([secretContext("48213", "llm_api_key")]);
    const write = p.log.find((r) => r.text.includes("INSERT INTO tenant_secrets"))!;
    expect(JSON.stringify(p.log)).not.toContain("sk-secret-1");
    expect(String(write.values?.[2])).toBe("sealed:11");
    const read = new FakePool((t) => (t.includes("tenant_secrets") ? [{ "?column?": 1 }] : []));
    const page = await readEnrichment("48213", read, { TENANT_KEK_ID: "k" } as unknown as NodeJS.ProcessEnv);
    expect(page.keySet).toBe(true);
    expect(read.texts().some((t) => t.includes("ciphertext"))).toBe(false);
  });

  test("without a KMS key nothing is saved; removing a key deletes it", async () => {
    const p = new FakePool((t) => (t.includes("FROM tenants") ? [{ "?column?": 1 }] : []));
    expect(await writeEnrichment("48213", ENRICHMENT_DEFAULTS, { set: "sk-12345678", remove: false }, "o", null, p)).toBe("no_kms");
    expect(p.log.length).toBe(0);
    await writeEnrichment("48213", ENRICHMENT_DEFAULTS, { set: null, remove: true }, "o", null, p);
    expect(p.texts().some((t) => t.startsWith("DELETE FROM tenant_secrets"))).toBe(true);
  });
});
