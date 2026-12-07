// External enrichment storage (server only): org_rules model.enrichment in tenant_settings, and the key of an
// account's own LLM endpoint, KMS-encrypted in tenant_secrets and never read back.
import { withTenant, type Connector } from "./db";
import { enrichmentFromStored, mergeEnrichment, SECRET_LLM_KEY, type Enrichment } from "./enrichment";
import { DEFAULTS, toOrgConfig } from "./settings-model";

/** KMS associated data, as the pr-miner decrypts it: a secret only opens for its tenant and name. */
export const secretContext = (tenantId: string, name: string) => `riffle-tenant-secret:${tenantId}:${name}`;

export interface Kms {
  /** The KMS key name and the ciphertext of plaintext under it with the given associated data. */
  encrypt(plaintext: string, aad: string): Promise<{ kekName: string; ciphertext: Buffer }>;
}

const METADATA_TOKEN = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";

/** Cloud KMS over REST with the workload's token; null when TENANT_KEK_ID is not set (keys cannot be stored). */
export function kmsFromEnv(env: NodeJS.ProcessEnv = process.env, f: typeof fetch = fetch): Kms | null {
  const kekName = env.TENANT_KEK_ID;
  if (!kekName) return null;
  return {
    async encrypt(plaintext, aad) {
      const t = await f(METADATA_TOKEN, { headers: { "Metadata-Flavor": "Google" } });
      if (!t.ok) throw new Error(`metadata token: ${t.status}`);
      const { access_token } = (await t.json()) as { access_token: string };
      const r = await f(`https://cloudkms.googleapis.com/v1/${kekName}:encrypt`, {
        method: "POST",
        headers: { Authorization: `Bearer ${access_token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          plaintext: Buffer.from(plaintext).toString("base64"),
          additionalAuthenticatedData: Buffer.from(aad).toString("base64"),
        }),
      });
      if (!r.ok) throw new Error(`kms encrypt: ${r.status}`); // the body is not logged: it may echo the request
      const { ciphertext } = (await r.json()) as { ciphertext: string };
      return { kekName, ciphertext: Buffer.from(ciphertext, "base64") };
    },
  };
}

export interface EnrichmentPage {
  enrichment: Enrichment;
  /** A key for an own endpoint is stored (it is never read back). */
  keySet: boolean;
  /** Keys can be stored here (TENANT_KEK_ID is set). */
  canStoreKeys: boolean;
}

export function readEnrichment(tenantId: string, connector?: Connector, env = process.env): Promise<EnrichmentPage> {
  return withTenant(
    tenantId,
    async (q) => {
      const [s] = await q<{ rules: unknown }>("SELECT rules FROM tenant_settings WHERE tenant_id = $1", [tenantId]);
      const [k] = await q("SELECT 1 FROM tenant_secrets WHERE tenant_id = $1 AND name = $2", [tenantId, SECRET_LLM_KEY]);
      return { enrichment: enrichmentFromStored(s?.rules), keySet: !!k, canStoreKeys: !!env.TENANT_KEK_ID };
    },
    { connector },
  );
}

export type EnrichmentOutcome = "saved" | "not_registered" | "no_kms";

/** Save model.enrichment and the key change in one transaction as the tenant. The key is encrypted first. */
export async function writeEnrichment(
  tenantId: string,
  e: Enrichment,
  key: { set: string | null; remove: boolean },
  login: string,
  kms: Kms | null,
  connector?: Connector,
): Promise<EnrichmentOutcome> {
  let sealed: { kekName: string; ciphertext: Buffer } | null = null;
  if (key.set) {
    if (!kms) return "no_kms";
    sealed = await kms.encrypt(key.set, secretContext(tenantId, SECRET_LLM_KEY));
  }
  return withTenant(
    tenantId,
    async (q) => {
      const [tenant] = await q("SELECT 1 FROM tenants WHERE tenant_id = $1 FOR UPDATE", [tenantId]);
      if (!tenant) return "not_registered";
      const [stored] = await q<{ rules: unknown }>("SELECT rules FROM tenant_settings WHERE tenant_id = $1 FOR UPDATE", [tenantId]);
      await q(
        `INSERT INTO tenant_settings (tenant_id, config, rules, updated_at, updated_by) VALUES ($1, $2::jsonb, $3::jsonb, now(), $4)
         ON CONFLICT (tenant_id) DO UPDATE SET rules = EXCLUDED.rules, updated_at = now(), updated_by = EXCLUDED.updated_by`,
        [tenantId, JSON.stringify(toOrgConfig(DEFAULTS)), JSON.stringify(mergeEnrichment(stored?.rules, e)), login],
      );
      if (sealed)
        await q(
          `INSERT INTO tenant_secrets (tenant_id, name, ciphertext, kek_name, updated_by) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (tenant_id, name) DO UPDATE SET ciphertext = EXCLUDED.ciphertext, kek_name = EXCLUDED.kek_name,
             updated_at = now(), updated_by = EXCLUDED.updated_by`,
          [tenantId, SECRET_LLM_KEY, sealed.ciphertext, sealed.kekName, login],
        );
      else if (key.remove) await q("DELETE FROM tenant_secrets WHERE tenant_id = $1 AND name = $2", [tenantId, SECRET_LLM_KEY]);
      return "saved";
    },
    { connector },
  );
}
