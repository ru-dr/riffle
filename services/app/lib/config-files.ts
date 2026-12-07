// The .github/riffle.yml files the worker stored for an installation (repo_settings), for the Settings page.
import { withTenant, type Connector } from "./db";

export interface ConfigFile {
  full_name: string;
  scope: "org" | "repo";
  /** A valid file is in force (the last valid one, if the current file is invalid). */
  in_force: boolean;
  error: string | null;
  updated_at: Date;
}

export function readConfigFiles(tenantId: string, connector?: Connector): Promise<ConfigFile[]> {
  return withTenant(
    tenantId,
    async (q) =>
      (
        await q<{ full_name: string; scope: "org" | "repo"; in_force: boolean; error: string | null; updated_at: Date }>(
          `SELECT full_name, scope, config IS NOT NULL AS in_force, error, updated_at
             FROM repo_settings WHERE tenant_id = $1 ORDER BY scope, lower(full_name) LIMIT 500`,
          [tenantId],
        )
      ).map((r) => ({ ...r, updated_at: new Date(r.updated_at) })),
    { readOnly: true, connector },
  );
}
