// What the dashboard reads. Every function goes through withTenant (lib/db.ts), so row-level
// security limits it to the one installation; the WHERE tenant_id = $1 below is for the index
// (score_results_latest_per_pr is on tenant_id, repo, pr_number, scored_at DESC), not for safety.
import { withTenant, type Connector } from "./db";
import type { Score } from "./ranking";

const SCORE_COLUMNS = `delivery_id, repo, pr_number, head_sha, trigger, p_lands_clean, p_lands_after_rework,
  p_goes_nowhere, rank_score, rank_mode, rank_band, model_version, miner_version, unranked_reason, explanation,
  scored_at`;

export interface Tenant {
  tenant_id: string;
  account_login: string;
  account_type: "Organization" | "User";
  status: "active" | "suspended" | "deleting";
  installed_at: Date;
}

export interface Overview {
  /** null: no tenants row yet (the install has not been processed). */
  tenant: Tenant | null;
  repos: number;
  scores: number;
}

export function overview(tenantId: string, connector?: Connector): Promise<Overview> {
  return withTenant(
    tenantId,
    async (q) => {
      const [tenant] = await q<Tenant>(
        "SELECT tenant_id, account_login, account_type, status, installed_at FROM tenants WHERE tenant_id = $1",
        [tenantId],
      );
      const [c] = await q<{ repos: string; scores: string }>(
        `SELECT (SELECT count(*) FROM repos WHERE tenant_id = $1) AS repos,
                (SELECT count(*) FROM (SELECT 1 FROM score_results WHERE tenant_id = $1 LIMIT 1) s) AS scores`,
        [tenantId],
      );
      return { tenant: tenant ?? null, repos: Number(c?.repos ?? 0), scores: Number(c?.scores ?? 0) };
    },
    { readOnly: true, connector },
  );
}

/** How far back the queue looks; older PRs with no new event are assumed gone. */
export const QUEUE_DAYS = 60;
export const QUEUE_LIMIT = 500;

/**
 * The latest score of each PR that is not known to be closed. Nothing records PR state yet
 * (outcome-events are not published, services/intake/README.md), so "open" means: scored in the
 * last QUEUE_DAYS days and with no closed_at in the tenant's own mined_prs row.
 */
export function openQueue(tenantId: string, connector?: Connector): Promise<Score[]> {
  return withTenant(
    tenantId,
    (q) =>
      q<Score>(
        `SELECT * FROM (
           SELECT DISTINCT ON (s.repo, s.pr_number) ${SCORE_COLUMNS.split(",").map((c) => `s.${c.trim()}`).join(", ")}
             FROM score_results s
            WHERE s.tenant_id = $1 AND s.scored_at > now() - make_interval(days => $2)
            ORDER BY s.repo, s.pr_number, s.scored_at DESC
         ) latest
         WHERE NOT EXISTS (
           SELECT 1 FROM mined_prs m
            WHERE m."tenant_id" = $1 AND m."repo" = latest.repo AND m."pr_number" = latest.pr_number
              AND m."closed_at" IS NOT NULL)
         ORDER BY latest.scored_at DESC
         LIMIT $3`,
        [tenantId, QUEUE_DAYS, QUEUE_LIMIT],
      ),
    { readOnly: true, connector },
  ).then((rows) => rows.map(normalise));
}

/** Every score of one PR, newest first. */
export function prHistory(tenantId: string, repo: string, prNumber: number, connector?: Connector): Promise<Score[]> {
  return withTenant(
    tenantId,
    (q) =>
      q<Score>(
        `SELECT ${SCORE_COLUMNS} FROM score_results
          WHERE tenant_id = $1 AND repo = $2 AND pr_number = $3
          ORDER BY scored_at DESC LIMIT 200`,
        [tenantId, repo, prNumber],
      ),
    { readOnly: true, connector },
  ).then((rows) => rows.map(normalise));
}

// pg returns double precision as number and timestamptz as Date already; integer is number.
function normalise(r: Score): Score {
  return { ...r, pr_number: Number(r.pr_number), scored_at: new Date(r.scored_at) };
}
