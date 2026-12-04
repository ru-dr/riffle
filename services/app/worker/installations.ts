// The tenant rows an installation event leads to (contracts/installation_event.schema.json).
//
// ADR 0032 puts install and uninstall in Argo Workflows (tenant-install, tenant-uninstall), started by
// this service. That engine is not installed yet, so until it is the worker applies the one step that
// every other service waits for, the tenants and repos rows, directly. Each step is idempotent and
// keyed on the installation id, so when the workflow lands this same function becomes its first step
// and nothing changes for the data:
//   created                    tenant active, repos = the ones listed (a reinstall in the grace period
//                              makes a deleting tenant active again, which cancels the deletion)
//   deleted                    tenant deleting; rows, objects and the data key are destroyed 30 days later
//                              by tenant-uninstall (not built: nothing is destroyed yet)
//   suspend / unsuspend        tenant suspended / active
//   new_permissions_accepted   tenant row made if missing; status unchanged
//   added / removed            repos added / removed (tenant row made if missing)
import { isTenantId, withTenant, type Connector, type Query } from "../lib/db";

export interface Repository {
  id: number;
  full_name: string;
}

export interface InstallationEvent {
  delivery_id: string;
  tenant_id: string;
  event: "installation" | "installation_repositories";
  action: "created" | "deleted" | "suspend" | "unsuspend" | "new_permissions_accepted" | "added" | "removed";
  account_login: string;
  account_type: "Organization" | "User";
  repositories_added: Repository[];
  repositories_removed: Repository[];
  received_at: string;
}

const ACTIONS = new Set(["created", "deleted", "suspend", "unsuspend", "new_permissions_accepted", "added", "removed"]);
const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

/** Parse and check a message body; throws on anything the contract does not allow. */
export function parseEvent(body: string): InstallationEvent {
  const e = JSON.parse(body) as InstallationEvent;
  const repos = (v: unknown): v is Repository[] =>
    Array.isArray(v) &&
    v.every((r) => Number.isInteger(r?.id) && r.id > 0 && typeof r.full_name === "string" && REPO.test(r.full_name));
  if (
    !e ||
    typeof e.delivery_id !== "string" ||
    !isTenantId(e.tenant_id) ||
    (e.event !== "installation" && e.event !== "installation_repositories") ||
    !ACTIONS.has(e.action) ||
    typeof e.account_login !== "string" ||
    !e.account_login ||
    (e.account_type !== "Organization" && e.account_type !== "User") ||
    !repos(e.repositories_added) ||
    !repos(e.repositories_removed)
  ) {
    throw new Error("not an installation_event");
  }
  return e;
}

type Status = "active" | "suspended" | "deleting";

/** Insert the tenant, or update it; status null keeps the current one (a new row is active). */
async function upsertTenant(q: Query, e: InstallationEvent, status: Status | null) {
  await q(
    `INSERT INTO tenants (tenant_id, account_login, account_type, status)
     VALUES ($1, $2, $3, COALESCE($4, 'active'))
     ON CONFLICT (tenant_id) DO UPDATE SET
       account_login = EXCLUDED.account_login,
       account_type  = EXCLUDED.account_type,
       status        = COALESCE($4, tenants.status),
       updated_at    = now()`,
    [e.tenant_id, e.account_login, e.account_type, status],
  );
}

async function addRepos(q: Query, tenantId: string, repos: Repository[]) {
  if (repos.length === 0) return;
  await q(
    `INSERT INTO repos (tenant_id, repo_id, full_name)
     SELECT $1, r.id, r.full_name FROM unnest($2::bigint[], $3::text[]) AS r(id, full_name)
     ON CONFLICT (tenant_id, repo_id) DO UPDATE SET full_name = EXCLUDED.full_name`,
    [tenantId, repos.map((r) => r.id), repos.map((r) => r.full_name)],
  );
}

async function removeRepos(q: Query, tenantId: string, ids: number[]) {
  if (ids.length === 0) return;
  await q("DELETE FROM repos WHERE tenant_id = $1 AND repo_id = ANY($2::bigint[])", [tenantId, ids]);
}

/** Apply one event in one transaction under the event's tenant (row-level security). */
export async function applyEvent(e: InstallationEvent, connector?: Connector): Promise<string> {
  return withTenant(
    e.tenant_id,
    async (q) => {
      switch (e.action) {
        case "created": {
          await upsertTenant(q, e, "active");
          // created lists every repository the installation covers: make the rows match it exactly.
          const keep = e.repositories_added.map((r) => r.id);
          await q("DELETE FROM repos WHERE tenant_id = $1 AND NOT (repo_id = ANY($2::bigint[]))", [e.tenant_id, keep]);
          await addRepos(q, e.tenant_id, e.repositories_added);
          return "tenant_active";
        }
        case "deleted": {
          const rows = await q(
            "UPDATE tenants SET status = 'deleting', updated_at = now() WHERE tenant_id = $1 RETURNING tenant_id",
            [e.tenant_id],
          );
          return rows.length ? "tenant_deleting" : "tenant_unknown";
        }
        case "suspend":
          await upsertTenant(q, e, "suspended");
          return "tenant_suspended";
        case "unsuspend":
          await upsertTenant(q, e, "active");
          return "tenant_active";
        case "new_permissions_accepted":
          await upsertTenant(q, e, null);
          return "tenant_updated";
        case "added":
          await upsertTenant(q, e, null);
          await addRepos(q, e.tenant_id, e.repositories_added);
          return "repos_added";
        case "removed":
          await upsertTenant(q, e, null);
          await removeRepos(
            q,
            e.tenant_id,
            e.repositories_removed.map((r) => r.id),
          );
          return "repos_removed";
      }
    },
    { connector },
  );
}
