"use server";

// Switch an account between the Free and Pro plans. Plans are a test switch for now: there is no
// billing, so whoever administers the account may pick either (ADR on plans: tenants.plan, read by
// the scorer within PLAN_CACHE_SECONDS). Only the account itself (a personal account) or an org
// admin may change it; the write runs under the tenant's row-level security.
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireInstallation } from "@/lib/auth";
import { withTenant } from "@/lib/db";
import { config } from "@/lib/github";
import type { Installation, Session } from "@/lib/session";

const PLANS = new Set(["free", "pro"]);

async function canAdminister(session: Session, installation: Installation): Promise<boolean> {
  if (installation.account_type === "User") {
    return session.user.login.toLowerCase() === installation.account_login.toLowerCase();
  }
  try {
    const r = await fetch(`${config().apiUrl}/user/memberships/orgs/${encodeURIComponent(installation.account_login)}`, {
      headers: { Authorization: `Bearer ${session.token}`, Accept: "application/vnd.github+json" },
      cache: "no-store",
    });
    if (!r.ok) return false;
    const m = (await r.json()) as { role?: string; state?: string };
    return m.role === "admin" && m.state === "active";
  } catch {
    return false;
  }
}

export async function setPlan(formData: FormData): Promise<void> {
  const tenantId = String(formData.get("tenant") ?? "");
  const plan = String(formData.get("plan") ?? "");
  const back = String(formData.get("back") ?? "");
  const { session, installation } = await requireInstallation(tenantId);
  if (!PLANS.has(plan)) throw new Error("unknown plan");
  if (!(await canAdminister(session, installation))) throw new Error("only the account owner or an org admin can change the plan");
  await withTenant(tenantId, (q) => q("UPDATE tenants SET plan = $1 WHERE tenant_id = $2", [plan, tenantId]));
  revalidatePath(`/i/${tenantId}`, "layout");
  redirect(back.startsWith(`/i/${tenantId}`) ? back : `/i/${tenantId}`);
}
