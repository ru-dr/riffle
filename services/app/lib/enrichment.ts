// The Settings page's External enrichment section: org_rules model.enrichment (off by default). Pure, shared with
// the browser; storage is in enrichment-store.ts. tests/enrichment.test.ts checks it against the contract.
import { ORG_RULES_VERSION } from "./model-settings";

export type Provider = "hosted" | "own";
export const PROVIDERS: Provider[] = ["hosted", "own"];
export const SECRET_LLM_KEY = "llm_api_key";

export interface Enrichment {
  enabled: boolean;
  provider: Provider;
  endpoint: string | null;
  model: string | null;
  timeoutSeconds: number;
  maxConcurrent: number;
}

export const ENRICHMENT_DEFAULTS: Enrichment = {
  enabled: false,
  provider: "hosted",
  endpoint: null,
  model: null,
  timeoutSeconds: 60,
  maxConcurrent: 2,
};
export const ENRICHMENT_BOUNDS = { timeoutSeconds: { min: 5, max: 600 }, maxConcurrent: { min: 1, max: 16 } } as const;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const obj = (v: unknown) => (isObj(v) ? v : {});
const int = (v: unknown, b: { min: number; max: number }) =>
  typeof v === "number" && Number.isInteger(v) && v >= b.min && v <= b.max ? v : undefined;
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

/** Stored org_rules back to settings; anything missing or invalid is its default (off), as the pr-miner reads it. */
export function enrichmentFromStored(rules: unknown): Enrichment {
  const e = obj(obj(obj(rules).model).enrichment);
  const D = ENRICHMENT_DEFAULTS;
  return {
    enabled: e.enabled === true,
    provider: PROVIDERS.includes(e.llm_provider as Provider) ? (e.llm_provider as Provider) : D.provider,
    endpoint: str(e.llm_endpoint),
    model: str(e.llm_model),
    timeoutSeconds: int(e.llm_timeout_seconds, ENRICHMENT_BOUNDS.timeoutSeconds) ?? D.timeoutSeconds,
    maxConcurrent: int(e.llm_max_concurrent, ENRICHMENT_BOUNDS.maxConcurrent) ?? D.maxConcurrent,
  };
}

export function toEnrichmentDoc(e: Enrichment) {
  return {
    enabled: e.enabled,
    llm_provider: e.provider,
    llm_endpoint: e.endpoint,
    llm_model: e.model,
    llm_timeout_seconds: e.timeoutSeconds,
    llm_max_concurrent: e.maxConcurrent,
  };
}

/** The stored org_rules document with model.enrichment set; every other key is kept. */
export function mergeEnrichment(stored: unknown, e: Enrichment): Record<string, unknown> {
  const doc = obj(stored);
  return { ...doc, schema_version: ORG_RULES_VERSION, model: { ...obj(doc.model), enrichment: toEnrichmentDoc(e) } };
}

// ---- the form

export interface EnrichmentInput {
  enabled: boolean;
  provider: string;
  endpoint: string;
  model: string;
  timeoutSeconds: string;
  maxConcurrent: string;
  /** A new key, or "" to keep the stored one. */
  apiKey: string;
  removeKey: boolean;
}

export type EnrichmentField = "provider" | "endpoint" | "model" | "api_key" | "timeout" | "concurrent";
export type EnrichmentErrors = Partial<Record<EnrichmentField, string>>;

/** Checks every value; keySet says whether a key is stored already (an own endpoint needs one to be switched on). */
export function parseEnrichment(
  i: EnrichmentInput,
  keySet: boolean,
): { ok: true; value: Enrichment; apiKey: string | null; removeKey: boolean } | { ok: false; errors: EnrichmentErrors } {
  const errors: EnrichmentErrors = {};
  const provider = PROVIDERS.includes(i.provider as Provider) ? (i.provider as Provider) : undefined;
  if (!provider) errors.provider = "Choose hosted or your own endpoint.";
  const B = ENRICHMENT_BOUNDS;
  const timeout = Number(i.timeoutSeconds);
  if (!Number.isInteger(timeout) || timeout < B.timeoutSeconds.min || timeout > B.timeoutSeconds.max)
    errors.timeout = `Enter whole seconds from ${B.timeoutSeconds.min} to ${B.timeoutSeconds.max}.`;
  const conc = Number(i.maxConcurrent);
  if (!Number.isInteger(conc) || conc < B.maxConcurrent.min || conc > B.maxConcurrent.max)
    errors.concurrent = `Enter a whole number from ${B.maxConcurrent.min} to ${B.maxConcurrent.max}.`;
  const endpoint = i.endpoint.trim() || null;
  const model = i.model.trim() || null;
  const apiKey = i.apiKey.trim() || null;
  if (endpoint) {
    let u: URL | undefined;
    try {
      u = new URL(endpoint);
    } catch {}
    if (!u || u.protocol !== "https:" || u.username || u.password) errors.endpoint = "Enter an https:// URL, without a key in it.";
  }
  if (model && model.length > 200) errors.model = "Enter a model name of at most 200 characters.";
  if (apiKey && (apiKey.length < 8 || apiKey.length > 1000 || /\s/.test(apiKey))) errors.api_key = "That does not look like an API key.";
  // Own endpoint: complete even with enrichment off, because Ask AI on PR pages uses it too (services/explainer).
  if (provider === "own") {
    if (!endpoint) errors.endpoint ??= "Your endpoint's base URL is needed.";
    if (!model) errors.model ??= "The model name your endpoint expects is needed.";
    if (!apiKey && (!keySet || i.removeKey)) errors.api_key ??= "Enter your endpoint's API key.";
  }
  if (Object.keys(errors).length) return { ok: false, errors };
  return {
    ok: true,
    value: { enabled: i.enabled, provider: provider!, endpoint, model, timeoutSeconds: timeout, maxConcurrent: conc },
    apiKey,
    removeKey: i.removeKey && !apiKey,
  };
}
