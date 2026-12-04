"use server";

// "Ask AI" on the PR page (ADR 0038): ask the explainer for one score's AI summary, or a new one.
// Anyone who can see the installation may ask; the explainer refuses unless the installation opted
// in (tenants.ai_review) and caps calls per installation per hour. On success the page is refreshed,
// so the stored summary renders from Postgres like any other.
import { refresh } from "next/cache";
import { getSession } from "@/lib/auth";
import { isTenantId } from "@/lib/db";
import { askExplainer, explainerConfig, type AskResult } from "@/lib/explainer";
import { canSee } from "@/lib/session";

export type AskState = AskResult | null;

export async function askAi(_prev: AskState, formData: FormData): Promise<AskState> {
  const tenantId = String(formData.get("tenant") ?? "");
  const deliveryId = String(formData.get("delivery") ?? "");
  const regenerate = formData.get("regenerate") === "1";
  const session = await getSession();
  if (!session) return { ok: false, error: "signed_out", message: "Your session ended. Sign in again." };
  if (!isTenantId(tenantId) || !canSee(session, tenantId)) {
    return { ok: false, error: "forbidden", message: "You cannot see this installation." };
  }
  if (deliveryId.length === 0 || deliveryId.length > 200) {
    return { ok: false, error: "bad_request", message: "No score to summarise." };
  }
  const result = await askExplainer(explainerConfig(), tenantId, deliveryId, regenerate);
  if (result.ok) refresh();
  else {
    console.error(
      JSON.stringify({ level: "warn", msg: "ask ai failed", tenant_id: tenantId, delivery_id: deliveryId, error: result.error }),
    );
  }
  return result;
}
