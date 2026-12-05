// "Retrain now" on the Model section (ADR 0043): an admin of a Pro installation asks for one repo's own model
// to be retrained, outside the health check's schedule. The request is a row in retrain_requests (migration
// 20261212000001); a retrain-requests Job (python -m riffle_trainer.retrain --apply --requested-only), which the
// hourly retrain-dispatch starts when a request waits (ADR 0045), claims it, trains the repo with reason manual
// and registers a version without an alias.
// promote-models still decides whether that version serves: a request never forces @champion.
//
// Limits, so a button cannot fill the training queue: one open (pending or running) request per repo, also a
// unique index in the database, and at most RETRAIN_DAILY_LIMIT requests per installation in 24 hours.
import { withTenant, type Connector } from "./db";
import { RETRAIN_DAILY_LIMIT, type RetrainInfo, type RetrainRequest, type RetrainStatus } from "./model-settings";

export { RETRAIN_DAILY_LIMIT, type RetrainInfo, type RetrainRequest, type RetrainStatus };

export type RequestOutcome = "requested" | "already_open" | "daily_limit" | "unknown_repo" | "not_registered";

const iso = (v: Date | string | null): string | null => (v === null || v === undefined ? null : new Date(v).toISOString());

/** The latest request per repo and the count of the last 24 hours, in one read-only transaction. */
export function readRetrainRequests(tenantId: string, connector?: Connector): Promise<RetrainInfo> {
  return withTenant(
    tenantId,
    async (q) => {
      const rows = await q<{
        repo: string;
        status: RetrainStatus;
        requested_by: string;
        requested_at: Date;
        handled_at: Date | null;
        registered_version: string | null;
        error: string | null;
      }>(
        `SELECT DISTINCT ON (repo) repo, status, requested_by, requested_at, handled_at, registered_version, error
           FROM retrain_requests WHERE tenant_id = $1
          ORDER BY repo, requested_at DESC, id DESC
          LIMIT 5000`,
        [tenantId],
      );
      const [c] = await q<{ n: string }>(
        "SELECT count(*) AS n FROM retrain_requests WHERE tenant_id = $1 AND requested_at > now() - interval '24 hours'",
        [tenantId],
      );
      const latest: Record<string, RetrainRequest> = {};
      for (const r of rows)
        latest[r.repo] = {
          repo: r.repo,
          status: r.status,
          requested_by: r.requested_by,
          requested_at: iso(r.requested_at)!,
          handled_at: iso(r.handled_at),
          registered_version: r.registered_version,
          error: r.error,
        };
      return { latest, last_day: Number(c?.n ?? 0), limit: RETRAIN_DAILY_LIMIT };
    },
    { readOnly: true, connector },
  );
}

/**
 * Insert a pending request for one repo, as the tenant (row-level security). The caller has checked the
 * session, the admin and the plan. The tenant row is locked first, so two presses at once cannot both pass
 * the daily count; the partial unique index catches a second open request for the same repo.
 */
export function requestRetrain(tenantId: string, repo: string, login: string, connector?: Connector): Promise<RequestOutcome> {
  return withTenant(
    tenantId,
    async (q) => {
      const [tenant] = await q("SELECT 1 FROM tenants WHERE tenant_id = $1 FOR UPDATE", [tenantId]);
      if (!tenant) return "not_registered";
      // A repository of the installation, or one the health check has measured (a repo since removed has none).
      const [known] = await q(
        `SELECT 1 FROM repos WHERE tenant_id = $1 AND full_name = $2
         UNION ALL SELECT 1 FROM model_health WHERE tenant_id = $1 AND repo = $2 LIMIT 1`,
        [tenantId, repo],
      );
      if (!known) return "unknown_repo";
      const [open] = await q(
        "SELECT 1 FROM retrain_requests WHERE tenant_id = $1 AND repo = $2 AND status IN ('pending', 'running')",
        [tenantId, repo],
      );
      if (open) return "already_open";
      const [c] = await q<{ n: string }>(
        "SELECT count(*) AS n FROM retrain_requests WHERE tenant_id = $1 AND requested_at > now() - interval '24 hours'",
        [tenantId],
      );
      if (Number(c?.n ?? 0) >= RETRAIN_DAILY_LIMIT) return "daily_limit";
      const inserted = await q(
        `INSERT INTO retrain_requests (tenant_id, repo, requested_by) VALUES ($1, $2, $3)
         ON CONFLICT (tenant_id, repo) WHERE status IN ('pending', 'running') DO NOTHING RETURNING id`,
        [tenantId, repo, login],
      );
      return inserted.length ? "requested" : "already_open";
    },
    { connector },
  );
}

export const OUTCOME_TEXT: Record<RequestOutcome, string> = {
  requested: "Retrain requested. It starts within the hour; promotion decides the next morning whether the new version serves.",
  already_open: "A retrain of this repo is already waiting or running.",
  daily_limit: `This installation has made ${RETRAIN_DAILY_LIMIT} retrain requests in the last 24 hours. Try again later.`,
  unknown_repo: "Riffle does not know this repo.",
  not_registered: "This account is still being registered. Try again in a minute.",
};

/** A repo name as score_results and model_health spell it: owner/name, GitHub's characters only. */
export const REPO_NAME = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
