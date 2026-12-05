"use server";

// "Ask AI": ask the explainer for one score's AI summary. The explainer enforces the opt-in and the hourly limit.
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
