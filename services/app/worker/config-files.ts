// .github/riffle.yml: read from the default branch, checked against org_config, stored per source in repo_settings.
// The scorer merges the sources at read time. An invalid file keeps the last valid one in force (fail open).
import Ajv2020 from "ajv/dist/2020";
import { parse } from "yaml";
import { withTenant, type Connector, type Query } from "../lib/db";
import schema from "../lib/org_config.schema.json";
import type { FileRead } from "./github-app";

export const PATH = ".github/riffle.yml";
const MAX_BYTES = 64 * 1024;

const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
const validate = ajv.compile(schema);

export type Checked = { config: Record<string, unknown> } | { error: string };

/** Parse and check one file's text; never throws. */
export function checkFile(text: string): Checked {
  if (Buffer.byteLength(text) > MAX_BYTES) return { error: `larger than ${MAX_BYTES / 1024} KiB` };
  let doc: unknown;
  try {
    doc = parse(text, { maxAliasCount: 100 });
  } catch (e) {
    return { error: `not valid YAML: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}` };
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return { error: "not a YAML mapping" };
  if (!validate(doc)) {
    const errs = (validate.errors ?? []).slice(0, 3).map((e) => `${e.instancePath || "/"} ${e.message ?? "is invalid"}`);
    return { error: errs.join("; ") };
  }
  return { config: doc as Record<string, unknown> };
}

/** The account's .github repository holds the org file. */
export const isOrgRepo = (fullName: string) => fullName.split("/")[1]?.toLowerCase() === ".github";

export type Stored = "cleared" | "stored" | "invalid";

/** Write one read in the tenant's transaction: missing clears it, invalid keeps the last valid config. */
export function storeFile(tenantId: string, fullName: string, read: FileRead, connector?: Connector): Promise<Stored> {
  const scope = isOrgRepo(fullName) ? "org" : "repo";
  return withTenant(
    tenantId,
    async (q: Query) => {
      if (read.status === "missing") {
        await q("DELETE FROM repo_settings WHERE tenant_id = $1 AND full_name = $2", [tenantId, fullName]);
        return "cleared";
      }
      // One org file per tenant: a renamed account replaces the old row. An unregistered tenant stores nothing.
      if (scope === "org")
        await q("DELETE FROM repo_settings WHERE tenant_id = $1 AND scope = 'org' AND full_name <> $2", [tenantId, fullName]);
      const c = checkFile(read.text);
      if ("config" in c) {
        await q(
          `INSERT INTO repo_settings (tenant_id, full_name, scope, config, file_sha, error)
           SELECT $1, $2, $3, $4::jsonb, $5, NULL WHERE EXISTS (SELECT 1 FROM tenants WHERE tenant_id = $1)
           ON CONFLICT (tenant_id, full_name) DO UPDATE SET scope = EXCLUDED.scope, config = EXCLUDED.config,
             file_sha = EXCLUDED.file_sha, error = NULL, updated_at = now()`,
          [tenantId, fullName, scope, JSON.stringify(c.config), read.sha],
        );
        return "stored";
      }
      await q(
        `INSERT INTO repo_settings (tenant_id, full_name, scope, config, file_sha, error)
         SELECT $1, $2, $3, NULL, $4, $5 WHERE EXISTS (SELECT 1 FROM tenants WHERE tenant_id = $1)
         ON CONFLICT (tenant_id, full_name) DO UPDATE SET file_sha = EXCLUDED.file_sha, error = EXCLUDED.error,
           updated_at = now()`,
        [tenantId, fullName, scope, read.sha, c.error],
      );
      return "invalid";
    },
    { connector },
  );
}

export interface Reader {
  readFile(installation: string, repo: string, path: string, ref?: string): Promise<FileRead>;
}

/** Read and store one repository's file (ref: a pushed commit, else the default branch). */
export async function syncRepo(
  gh: Reader,
  tenantId: string,
  fullName: string,
  ref?: string,
  connector?: Connector,
): Promise<Stored> {
  return storeFile(tenantId, fullName, await gh.readFile(tenantId, fullName, PATH, ref), connector);
}

/** The org file and the given repositories, a few at a time; throws if any read failed, so the event is retried. */
export async function syncInstallation(
  gh: Reader,
  tenantId: string,
  accountLogin: string,
  repos: string[],
  connector?: Connector,
  concurrency = 4,
): Promise<Record<Stored, number>> {
  const names = [`${accountLogin}/.github`, ...repos.filter((r) => !isOrgRepo(r))];
  const counts: Record<Stored, number> = { cleared: 0, stored: 0, invalid: 0 };
  let next = 0;
  let failed: unknown;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, names.length) }, async () => {
      while (next < names.length && failed === undefined) {
        const name = names[next++];
        try {
          counts[await syncRepo(gh, tenantId, name, undefined, connector)]++;
        } catch (e) {
          failed ??= e;
        }
      }
    }),
  );
  if (failed !== undefined) throw failed;
  return counts;
}

/** The repositories of a tenant, for a sync after new permissions are accepted. */
export function tenantRepos(tenantId: string, connector?: Connector): Promise<string[]> {
  return withTenant(
    tenantId,
    async (q) => (await q<{ full_name: string }>("SELECT full_name FROM repos WHERE tenant_id = $1", [tenantId])).map((r) => r.full_name),
    { readOnly: true, connector },
  );
}

export interface PushEvent {
  tenant_id: string;
  repo: string;
  after: string;
}

const SHA = /^[0-9a-f]{40}$/;
const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

/** A push to the default branch from outcome-events; null for every other kind (acknowledged, nothing to do). */
export function parsePush(body: string): PushEvent | null {
  const e = JSON.parse(body) as Record<string, unknown>;
  if (!e || typeof e !== "object") throw new Error("not an outcome_event");
  if (e.kind !== "push") return null;
  if (typeof e.tenant_id !== "string" || !/^[1-9][0-9]{0,19}$/.test(e.tenant_id) || typeof e.repo !== "string" ||
      !REPO.test(e.repo) || typeof e.after !== "string" || !SHA.test(e.after))
    throw new Error("not an outcome_event push");
  return { tenant_id: e.tenant_id, repo: e.repo, after: e.after };
}
