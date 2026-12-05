"use server";
// "Retrain now" (ADR 0043). A Server Action is a public POST endpoint, so this checks everything again: the
// session, that the user can see the installation, that GitHub says they administer its account (the same
// check as saving settings, ADR 0036), and that the plan has repo models (Pro), like the Model section's
// lifecycle controls (ADR 0039). The request goes through withTenant, so row-level security confines it.
import { refresh } from "next/cache";
import { getSession } from "@/lib/auth";
import { isTenantId } from "@/lib/db";
import { config } from "@/lib/github";
import { tenantPlan } from "@/lib/queries";
import { OUTCOME_TEXT, REPO_NAME, requestRetrain } from "@/lib/retrain";
import { canSee } from "@/lib/session";
import { canAdminister } from "@/lib/settings";

export interface RetrainState {
  ok: boolean;
  message: string;
}

const no = (message: string): RetrainState => ({ ok: false, message });

export async function retrainNow(tenantId: string, repo: string): Promise<RetrainState> {
  const session = await getSession();
  if (!session) return no("Your session has ended. Sign in again.");
  const installation = isTenantId(tenantId) ? canSee(session, tenantId) : undefined;
  if (!installation) return no("This account was not found among yours.");
  if (typeof repo !== "string" || !REPO_NAME.test(repo)) return no("Riffle does not know this repo.");
  const check = await canAdminister(config(), session, installation);
  if (!check.admin)
    return no(
      check.why === "unverified"
        ? "GitHub did not confirm that you administer this account, so nothing was requested."
        : `Only ${installation.account_type === "User" ? "the account's owner" : "an owner of the organisation"} can retrain a model.`,
    );
  try {
    const plan = await tenantPlan(tenantId);
    if (!plan.repo_model) return no("Repo models come with the Pro plan.");
    const outcome = await requestRetrain(tenantId, repo, session.user.login);
    console.log(
      JSON.stringify({ level: "info", msg: "retrain requested", tenant_id: tenantId, repo, user: session.user.login, outcome }),
    );
    if (outcome !== "requested") return no(OUTCOME_TEXT[outcome]);
  } catch (e) {
    console.error(JSON.stringify({ level: "error", msg: "retrain request failed", tenant_id: tenantId, repo, error: String(e) }));
    return no("Riffle could not take the request right now. Nothing was changed; try again in a minute.");
  }
  refresh();
  return { ok: true, message: OUTCOME_TEXT.requested };
}
