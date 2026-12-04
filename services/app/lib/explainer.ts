// The "Ask AI" call: the dashboard asks the explainer (services/explainer, ADR 0038) for one score's AI
// summary over the cluster network, POST {EXPLAINER_URL}/explain. The explainer checks the
// installation's opt-in (tenants.ai_review), reads and writes under row-level security, applies the
// hourly limit and ADR 0020's numbers check; this side only checked who is asking (the server action).
// The call waits for the LLM, so it can take a minute; if it takes longer than EXPLAINER_TIMEOUT_SECONDS
// the explainer still finishes and stores the summary, and asking again returns it.

export type AskResult =
  | { ok: true; summary: string; checklist: string[]; model: string; cached: boolean }
  | { ok: false; error: string; message: string };

export interface ExplainerConfig {
  url: string | null;
  timeoutMs: number;
}

export function explainerConfig(env: NodeJS.ProcessEnv = process.env): ExplainerConfig {
  const url = (env.EXPLAINER_URL ?? "").trim().replace(/\/+$/, "");
  const seconds = Number(env.EXPLAINER_TIMEOUT_SECONDS ?? "120");
  return { url: url || null, timeoutMs: (Number.isFinite(seconds) && seconds > 0 ? seconds : 120) * 1000 };
}

const FAILED = "The AI summary could not be written. Try again.";

export async function askExplainer(
  config: ExplainerConfig,
  tenantId: string,
  deliveryId: string,
  regenerate: boolean,
  fetchImpl: typeof fetch = fetch,
): Promise<AskResult> {
  if (!config.url) {
    return { ok: false, error: "unconfigured", message: "The AI summary is not set up for this dashboard (EXPLAINER_URL)." };
  }
  let r: Response;
  try {
    r = await fetchImpl(`${config.url}/explain`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant_id: tenantId, delivery_id: deliveryId, regenerate }),
      cache: "no-store",
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  } catch (e) {
    const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    return timedOut
      ? {
          ok: false,
          error: "timeout",
          message: "The model is still writing. Reload the page in a minute: the summary appears once it is stored.",
        }
      : { ok: false, error: "unreachable", message: "The explainer could not be reached. Try again later." };
  }
  let body: Record<string, unknown> | null = null;
  try {
    body = (await r.json()) as Record<string, unknown>;
  } catch {
    body = null;
  }
  if (r.ok && body && typeof body.summary === "string" && typeof body.model === "string") {
    const list = Array.isArray(body.checklist) ? body.checklist : [];
    return {
      ok: true,
      summary: body.summary,
      checklist: list.filter((c): c is string => typeof c === "string"),
      model: body.model,
      cached: body.cached === true,
    };
  }
  return {
    ok: false,
    error: typeof body?.error === "string" ? body.error : `http_${r.status}`,
    message: typeof body?.message === "string" ? body.message : FAILED,
  };
}
