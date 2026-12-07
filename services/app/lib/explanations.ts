// Why a score ranks where it does: one row of explanations (contracts/explanation.schema.json, ADR 0034).
// The scorer writes the reasons; the explainer adds the optional AI summary when someone asks for it
// on the PR page ("Ask AI", ADR 0038). Shown only on the
// dashboard, never on GitHub (ADR 0020). Read through withTenant, so row-level security limits it to
// the one installation. A missing or unreadable explanation is not an error for the page: the rank
// stands without it (fail open).
import { parseAttribution, type Attribution } from "./attribution";
import { isTenantId, withTenant, type Connector } from "./db";

export type Direction = "raises" | "lowers";

export interface Reason {
  feature: string;
  /** The input's value as the model saw it; null when it was unknown (null is not 0). */
  value: number | string | boolean | null;
  direction: Direction;
  weight: number;
  text: string;
}

export interface AiSummary {
  summary: string;
  checklist: string[];
  model: string;
  at: Date;
}

export interface Explanation {
  delivery_id: string;
  model_version: string;
  reasons: Reason[];
  /** The full attribution (ADR 0035); null on scores from before it, or when it does not add up. */
  attribution: Attribution | null;
  /** null until someone asked for one ("Ask AI") and the explainer wrote it. */
  ai: AiSummary | null;
  /** The installation that owns the score. */
  tenant_id: string;
  /** tenants.ai_review: the installation opted in, so the page offers "Ask AI" and shows the summary. */
  ai_review: boolean;
  created_at: Date;
}

export interface ExplanationRow {
  delivery_id: string;
  model_version: string;
  reasons: unknown;
  attribution?: unknown;
  llm_summary: string | null;
  llm_checklist: unknown;
  llm_model: string | null;
  llm_at: Date | string | null;
  created_at: Date | string;
}

const COLUMNS = "delivery_id, model_version, reasons, attribution, llm_summary, llm_checklist, llm_model, llm_at, created_at";

function json(v: unknown): unknown {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return null;
  }
}

function reason(v: unknown): Reason | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  const value = r.value;
  if (
    typeof r.feature !== "string" ||
    (r.direction !== "raises" && r.direction !== "lowers") ||
    typeof r.weight !== "number" ||
    !Number.isFinite(r.weight) ||
    typeof r.text !== "string" ||
    !(value === null || ["number", "string", "boolean"].includes(typeof value))
  ) {
    return null;
  }
  return { feature: r.feature, value: value as Reason["value"], direction: r.direction, weight: r.weight, text: r.text };
}

/** A database row to what the page shows; anything malformed is left out rather than shown wrong. */
export function toExplanation(
  row: ExplanationRow,
  tenant: { tenant_id: string; ai_review: boolean } = { tenant_id: "", ai_review: false },
): Explanation | null {
  const raw = json(row.reasons);
  const reasons = (Array.isArray(raw) ? raw : [])
    .map(reason)
    .filter((r): r is Reason => r !== null)
    .sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight));
  if (reasons.length === 0) return null;
  const list = json(row.llm_checklist);
  const ai =
    row.llm_summary && row.llm_model && row.llm_at
      ? {
          summary: row.llm_summary,
          checklist: Array.isArray(list) ? list.filter((c): c is string => typeof c === "string" && c.length > 0) : [],
          model: row.llm_model,
          at: new Date(row.llm_at),
        }
      : null;
  return {
    delivery_id: row.delivery_id,
    model_version: row.model_version,
    reasons,
    attribution: parseAttribution(row.attribution ?? null),
    ai,
    tenant_id: tenant.tenant_id,
    ai_review: tenant.ai_review,
    created_at: new Date(row.created_at),
  };
}

/** The explanation of one score, as one installation; null when there is none. */
export function explanationFor(
  tenantId: string,
  deliveryId: string,
  connector?: Connector,
): Promise<Explanation | null> {
  return withTenant(
    tenantId,
    async (q) => {
      const [row] = await q<ExplanationRow & Record<string, unknown>>(
        `SELECT ${COLUMNS} FROM explanations WHERE tenant_id = $1 AND delivery_id = $2`,
        [tenantId, deliveryId],
      );
      if (!row) return null;
      const [t] = await q<{ ai_review: boolean }>("SELECT ai_review FROM tenants WHERE tenant_id = $1", [tenantId]);
      return toExplanation(row, { tenant_id: tenantId, ai_review: t?.ai_review === true });
    },
    { readOnly: true, connector },
  );
}

/**
 * The explanation of one score, looked up as each installation the user may see until one has it.
 * delivery_id is unique across tenants, so at most one answers; row-level security keeps the others
 * from seeing it at all.
 */
export async function findExplanation(
  tenantIds: string[],
  deliveryId: string,
  connector?: Connector,
): Promise<Explanation | null> {
  for (const id of tenantIds.filter(isTenantId).slice(0, 20)) {
    const found = await explanationFor(id, deliveryId, connector);
    if (found) return found;
  }
  return null;
}

/** The rank attributions of many scores at once (the queue's inline reasons), keyed by delivery id. */
export async function attributionsFor(tenantId: string, deliveryIds: string[], connector?: Connector): Promise<Map<string, Attribution>> {
  const out = new Map<string, Attribution>();
  const ids = [...new Set(deliveryIds)].slice(0, 100);
  if (ids.length === 0) return out;
  const rows = await withTenant(
    tenantId,
    (q) =>
      q<{ delivery_id: string; attribution: unknown }>(
        "SELECT delivery_id, attribution FROM explanations WHERE tenant_id = $1 AND delivery_id = ANY($2::text[]) AND attribution IS NOT NULL",
        [tenantId, ids],
      ),
    { readOnly: true, connector },
  );
  for (const r of rows) {
    const a = parseAttribution(r.attribution ?? null);
    if (a) out.set(r.delivery_id, a);
  }
  return out;
}
