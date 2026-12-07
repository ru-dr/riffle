"use server";
// Save External enrichment. A Server Action is a public POST endpoint, so session, access, admin and every value
// are checked again. The key is never logged or returned.
import { refresh } from "next/cache";
import { getSession } from "@/lib/auth";
import { isTenantId } from "@/lib/db";
import { parseEnrichment, type EnrichmentErrors, type EnrichmentInput } from "@/lib/enrichment";
import { kmsFromEnv, readEnrichment, writeEnrichment } from "@/lib/enrichment-store";
import { config } from "@/lib/github";
import { canSee } from "@/lib/session";
import { canAdminister } from "@/lib/settings";

export interface EnrichmentState {
  ok: boolean;
  message: string;
  errors?: EnrichmentErrors;
}

const no = (message: string, errors?: EnrichmentErrors): EnrichmentState => ({ ok: false, message, errors });

export async function saveEnrichment(tenantId: string, input: EnrichmentInput): Promise<EnrichmentState> {
  const session = await getSession();
  if (!session) return no("Your session has ended. Sign in again, then save.");
  const installation = isTenantId(tenantId) ? canSee(session, tenantId) : undefined;
  if (!installation) return no("This account was not found among yours.");
  const check = await canAdminister(config(), session, installation);
  if (!check.admin)
    return no(
      check.why === "unverified"
        ? "GitHub did not confirm that you administer this account, so nothing was saved."
        : `Only ${installation.account_type === "User" ? "the account's owner" : "an owner of the organisation"} can change this.`,
    );
  if (!input || typeof input !== "object") return no("Nothing was sent.");
  const s = (v: unknown) => (typeof v === "string" ? v : "");
  const clean: EnrichmentInput = {
    enabled: input.enabled === true,
    provider: s(input.provider),
    endpoint: s(input.endpoint),
    model: s(input.model),
    timeoutSeconds: s(input.timeoutSeconds),
    maxConcurrent: s(input.maxConcurrent),
    apiKey: s(input.apiKey),
    removeKey: input.removeKey === true,
  };
  try {
    const { keySet } = await readEnrichment(tenantId);
    const parsed = parseEnrichment(clean, keySet);
    if (!parsed.ok) return no("Some values need fixing. Nothing was saved.", parsed.errors);
    const outcome = await writeEnrichment(
      tenantId,
      parsed.value,
      { set: parsed.apiKey, remove: parsed.removeKey },
      session.user.login,
      kmsFromEnv(),
    );
    if (outcome === "no_kms") return no("This installation cannot store keys (no KMS key is configured). Nothing was saved.");
    if (outcome === "not_registered") return no("This account is still being registered. Try again in a minute.");
    console.log(
      JSON.stringify({
        level: "info",
        msg: "enrichment saved",
        tenant_id: tenantId,
        user: session.user.login,
        enabled: parsed.value.enabled,
        provider: parsed.value.provider,
        key_changed: !!parsed.apiKey || parsed.removeKey,
      }),
    );
  } catch (e) {
    console.error(JSON.stringify({ level: "error", msg: "enrichment save failed", tenant_id: tenantId, error: (e as Error).name }));
    return no("Riffle could not save this right now. Nothing was changed; try again in a minute.");
  }
  refresh();
  return { ok: true, message: "Saved. New PRs are mined with these settings within a minute." };
}
