"use server";
// Saving an installation's settings (ADR 0036). A Server Action is a public POST endpoint, so this
// checks everything again instead of trusting the page: the session, that the user can see the
// installation, that GitHub says they administer its account, and every value. Next.js rejects a
// POST whose Origin is not this host (its CSRF check), and the session cookie is SameSite=Lax.
// The write goes through withTenant, so row-level security confines it to this installation.
import { revalidatePath } from "next/cache";
import { getSession } from "@/lib/auth";
import { isTenantId } from "@/lib/db";
import { config } from "@/lib/github";
import { parseModelForm, type ModelErrors } from "@/lib/model-settings";
import { tenantPlan } from "@/lib/queries";
import { canSee } from "@/lib/session";
import { canAdminister, writeSettings } from "@/lib/settings";
import { parseForm, type FieldErrors } from "@/lib/settings-model";

export interface SaveState {
  status: "idle" | "saved" | "error";
  message: string;
  errors?: FieldErrors & ModelErrors;
  /** Changes on every answer, so the page can tell two identical answers apart (one toast each). */
  at: number;
}

const fail = (message: string, errors?: FieldErrors & ModelErrors): SaveState => ({ status: "error", message, errors, at: Date.now() });

export async function saveSettings(tenantId: string, _prev: SaveState, form: FormData): Promise<SaveState> {
  const session = await getSession();
  if (!session) return fail("Your session has ended. Sign in again, then save.");
  const installation = isTenantId(tenantId) ? canSee(session, tenantId) : undefined;
  if (!installation) return fail("This account was not found among yours.");
  const check = await canAdminister(config(), session, installation);
  if (!check.admin)
    return fail(
      check.why === "unverified"
        ? "GitHub did not confirm that you administer this account, so nothing was saved."
        : `Only ${installation.account_type === "User" ? "the account's owner" : "an owner of the organisation"} can change these settings.`,
    );
  const parsed = parseForm(form);
  const model = parseModelForm(form);
  if (!parsed.ok || !model.ok)
    return fail("Some values need fixing. Nothing was saved.", {
      ...(parsed.ok ? {} : parsed.errors),
      ...(model.ok ? {} : model.errors),
    });
  try {
    // model.lifecycle only changes repo models, which a plan without them does not have (plan_entitlements):
    // the form does not offer it there, and a post that sends it anyway is not stored.
    const { repo_model } = model.value.lifecycle ? await tenantPlan(tenantId) : { repo_model: false };
    const modelInput = { ...model.value, lifecycle: repo_model ? model.value.lifecycle : undefined };
    const outcome = await writeSettings(tenantId, { ...parsed.value, model: modelInput }, session.user.login);
    if (outcome === "not_registered")
      return fail("This account is still being registered. Try again in a minute.");
  } catch (e) {
    console.error(JSON.stringify({ level: "error", msg: "settings save failed", tenant_id: tenantId, error: String(e) }));
    return fail("Riffle could not save right now. Nothing was changed; try again in a minute.");
  }
  console.log(
    JSON.stringify({
      level: "info",
      msg: "settings saved",
      tenant_id: tenantId,
      user: session.user.login,
      mode: parsed.value.settings.mode,
      riffle_mode: parsed.value.riffleMode ?? null,
    }),
  );
  revalidatePath(`/i/${tenantId}`, "layout");
  return { status: "saved", message: "Settings saved. New scores use them within a minute.", at: Date.now() };
}
