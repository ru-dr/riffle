// What the dashboard reads, always through withTenant. WHERE tenant_id = $1 is for the index, not for safety.
import { withTenant, type Connector } from "./db";
import type { RepoBackfill } from "./backfill";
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
  /** Repositories with ranking on (repos.enabled, Settings); the plan ranks the earliest of these. */
  enabled_repos: number;
  scores: number;
  plan: Plan;
}

/** A tenant's plan and what it gets, from the view plan_entitlements; free when there is no row. */
export interface Plan {
  plan: "free" | "pro";
  /** Repositories ranked (the first ones with a ranked PR, then the earliest added); null: no limit. */
  max_repos: number | null;
  /** How far back a PR's score history is shown. */
  history_days: number;
  /** A repository may have its own model (trained on its PRs); false: the global model only. */
  repo_model: boolean;
}

export const PLAN_LABEL: Record<Plan["plan"], string> = { free: "Free", pro: "Pro" };

// The tenant's plan, or free when it has no row yet. $1 is the tenant id.
const PLAN_OF_TENANT = "COALESCE((SELECT t.plan FROM tenants t WHERE t.tenant_id = $1), 'free')";
const PLAN_SQL = `SELECT e.plan, e.max_repos, e.history_days, e.repo_model FROM plan_entitlements e WHERE e.plan = ${PLAN_OF_TENANT}`;

export function overview(tenantId: string, connector?: Connector): Promise<Overview> {
  return withTenant(
    tenantId,
    async (q) => {
      const [tenant] = await q<Tenant>(
        "SELECT tenant_id, account_login, account_type, status, installed_at FROM tenants WHERE tenant_id = $1",
        [tenantId],
      );
      const [c] = await q<{ repos: string; enabled_repos: string; scores: string }>(
        `SELECT (SELECT count(*) FROM repos WHERE tenant_id = $1) AS repos,
                (SELECT count(*) FROM repos WHERE tenant_id = $1 AND enabled) AS enabled_repos,
                (SELECT count(*) FROM (SELECT 1 FROM score_results WHERE tenant_id = $1 LIMIT 1) s) AS scores`,
        [tenantId],
      );
      const [plan] = await q<Plan>(PLAN_SQL, [tenantId]);
      return {
        tenant: tenant ?? null,
        repos: Number(c?.repos ?? 0),
        enabled_repos: Number(c?.enabled_repos ?? c?.repos ?? 0),
        scores: Number(c?.scores ?? 0),
        plan: normalisePlan(plan),
      };
    },
    { readOnly: true, connector },
  );
}

/** The tenant's plan, for the header badge. */
export function tenantPlan(tenantId: string, connector?: Connector): Promise<Plan> {
  return withTenant(tenantId, (q) => q<Plan>(PLAN_SQL, [tenantId]), { readOnly: true, connector }).then(([p]) =>
    normalisePlan(p),
  );
}

/** How many of the tenant's repositories are ranked: those turned on, up to the plan's limit. */
export function rankedRepos(o: Pick<Overview, "repos" | "plan"> & { enabled_repos?: number }): number {
  const on = o.enabled_repos ?? o.repos;
  return o.plan.max_repos === null ? on : Math.min(on, o.plan.max_repos);
}

function normalisePlan(p: Plan | undefined): Plan {
  if (!p) throw new Error("plan_entitlements has no row for the tenant's plan");
  return {
    plan: p.plan,
    max_repos: p.max_repos === null ? null : Number(p.max_repos),
    history_days: Number(p.history_days),
    repo_model: p.repo_model === true,
  };
}

/** How far back the queue looks; older PRs with no new event are assumed gone. */
export const QUEUE_DAYS = 60;
export const QUEUE_LIMIT = 500;

/** The latest score of each PR scored in the last QUEUE_DAYS days, unless it closed after that score (outcome_prs
 * gets the close first, mined_prs later). A reopened PR is ranked again, so it comes back. */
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
           SELECT 1 FROM outcome_prs o
            WHERE o.tenant_id = $1 AND o.repo = latest.repo AND o.pr_number = latest.pr_number
              AND o.closed_at IS NOT NULL AND o.closed_at >= latest.scored_at)
           AND NOT EXISTS (
           SELECT 1 FROM mined_prs m
            WHERE m."tenant_id" = $1 AND m."repo" = latest.repo AND m."pr_number" = latest.pr_number
              AND m."closed_at" IS NOT NULL AND m."closed_at" >= latest.scored_at)
         ORDER BY latest.scored_at DESC
         LIMIT $3`,
        [tenantId, QUEUE_DAYS, QUEUE_LIMIT],
      ),
    { readOnly: true, connector },
  ).then((rows) => rows.map(normalise));
}

/** Every score of one PR inside the plan's history window (plan_entitlements.history_days), newest first. */
export function prHistory(tenantId: string, repo: string, prNumber: number, connector?: Connector): Promise<Score[]> {
  return withTenant(
    tenantId,
    (q) =>
      q<Score>(
        `SELECT ${SCORE_COLUMNS} FROM score_results
          WHERE tenant_id = $1 AND repo = $2 AND pr_number = $3
            AND scored_at > now() - make_interval(days => (
              SELECT e.history_days FROM plan_entitlements e WHERE e.plan = ${PLAN_OF_TENANT}))
          ORDER BY scored_at DESC LIMIT 200`,
        [tenantId, repo, prNumber],
      ),
    { readOnly: true, connector },
  ).then((rows) => rows.map(normalise));
}

export interface RepoSummary {
  full_name: string;
  /** Ranking on for this repository (Settings); off, its PRs are listed unranked. */
  enabled: boolean;
  added_at: Date;
  prs: number;
  scores: number;
  last_scored: Date | null;
  last_model: string | null;
}

/** The installation's repositories with how much Riffle has scored in each (last 90 days). */
export function repoSummaries(tenantId: string, connector?: Connector): Promise<RepoSummary[]> {
  return withTenant(
    tenantId,
    (q) =>
      q<RepoSummary>(
        `SELECT r.full_name, r.enabled, r.added_at,
                coalesce(s.prs, 0) AS prs, coalesce(s.scores, 0) AS scores, s.last_scored,
                (SELECT model_version FROM score_results l
                  WHERE l.tenant_id = $1 AND l.repo = r.full_name AND l.model_version IS NOT NULL
                  ORDER BY l.scored_at DESC LIMIT 1) AS last_model
           FROM repos r
           LEFT JOIN (
             SELECT repo, count(DISTINCT pr_number) AS prs, count(*) AS scores, max(scored_at) AS last_scored
               FROM score_results WHERE tenant_id = $1 AND scored_at > now() - make_interval(days => 90)
              GROUP BY repo
           ) s ON s.repo = r.full_name
          WHERE r.tenant_id = $1
          ORDER BY s.last_scored DESC NULLS LAST, r.full_name
          LIMIT 1000`,
        [tenantId],
      ),
    { readOnly: true, connector },
  ).then((rows) =>
    rows.map((r) => ({
      ...r,
      prs: Number(r.prs),
      scores: Number(r.scores),
      added_at: new Date(r.added_at),
      last_scored: r.last_scored ? new Date(r.last_scored) : null,
    })),
  );
}

/** Each repository's history backfill (repo_backfills) by name; a repository with none is absent. */
export function repoBackfills(tenantId: string, connector?: Connector): Promise<Map<string, RepoBackfill>> {
  return withTenant(
    tenantId,
    (q) =>
      q<RepoBackfill>(
        `SELECT r.full_name, b.status, b.requested_at, b.not_before, b.started_at, b.finished_at, b.attempts,
                b.rows_written, b.rescored, b.error
           FROM repo_backfills b
           JOIN repos r ON r.tenant_id = b.tenant_id AND r.repo_id = b.repo_id
          WHERE b.tenant_id = $1
          LIMIT 1000`,
        [tenantId],
      ),
    { readOnly: true, connector },
  ).then((rows) => {
    const date = (v: Date | string | null) => (v === null || v === undefined ? null : new Date(v));
    const count = (v: number | string | null) => (v === null || v === undefined ? null : Number(v));
    return new Map(
      rows.map((b) => [
        b.full_name,
        {
          full_name: b.full_name,
          status: b.status,
          requested_at: new Date(b.requested_at),
          not_before: new Date(b.not_before),
          started_at: date(b.started_at),
          finished_at: date(b.finished_at),
          attempts: Number(b.attempts),
          rows_written: count(b.rows_written),
          rescored: count(b.rescored),
          error: b.error,
        },
      ]),
    );
  });
}

/** The other PRs' rank scores this score's band was cut from, as the scorer saw them, newest first. */
export function bandPeers(
  tenantId: string,
  s: Pick<Score, "repo" | "pr_number" | "rank_mode" | "scored_at">,
  days = 90,
  limit = 1000,
  connector?: Connector,
): Promise<number[]> {
  return withTenant(
    tenantId,
    (q) =>
      q<{ rank_score: number }>(
        `SELECT rank_score FROM (
           SELECT DISTINCT ON (pr_number) pr_number, rank_score, scored_at FROM score_results
            WHERE tenant_id = $1 AND repo = $2 AND pr_number <> $3 AND rank_score IS NOT NULL AND rank_mode = $4
              AND scored_at < $5 AND scored_at > $5::timestamptz - make_interval(days => $6)
            ORDER BY pr_number, scored_at DESC
         ) latest ORDER BY scored_at DESC LIMIT $7`,
        [tenantId, s.repo, s.pr_number, s.rank_mode, s.scored_at, days, limit],
      ),
    { readOnly: true, connector },
  ).then((rows) => rows.map((r) => Number(r.rank_score)));
}

// pg returns double precision as number and timestamptz as Date already; integer is number.
function normalise(r: Score): Score {
  return { ...r, pr_number: Number(r.pr_number), scored_at: new Date(r.scored_at) };
}

/**
 * How many pull requests changed in the queue since a moment: scored (first time or again) or closed. The live
 * queue's polling fallback asks this every minute; it reads ids and times only.
 */
export function queueChangesSince(tenantId: string, since: Date, connector?: Connector): Promise<number> {
  return withTenant(
    tenantId,
    async (q) => {
      const [r] = await q<{ n: string }>(
        `SELECT count(*) AS n FROM (
           SELECT repo, pr_number FROM score_results WHERE tenant_id = $1 AND scored_at > $2
           UNION
           (SELECT repo, pr_number FROM outcome_prs WHERE tenant_id = $1 AND closed_at > $2
            UNION
            SELECT "repo", "pr_number" FROM mined_prs WHERE "tenant_id" = $1 AND "closed_at" > $2)
           INTERSECT
           SELECT repo, pr_number FROM score_results
            WHERE tenant_id = $1 AND scored_at > now() - make_interval(days => $3)
         ) changed`,
        [tenantId, since, QUEUE_DAYS],
      );
      return Number(r?.n ?? 0);
    },
    { readOnly: true, connector },
  );
}
