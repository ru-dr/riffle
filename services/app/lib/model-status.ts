// The Settings page's Model section, read side (ADR 0039): which model serves each repository and how
// it is doing. Everything comes from Postgres under row-level security: the newest score of each
// repository (score_results.model_version), the latest daily health check (model_health, written by
// pipelines/training/outcome/health.py, ADR 0037) and the stored settings (tenant_settings.rules and
// .config). The dashboard never asks MLflow, so a version's training date is not shown; when it first
// served the installation is.
import { withTenant, type Connector } from "./db";
import { GLOBAL_MODEL, parseModelVersion } from "./explain";
import { fromStored, type HealthStatus, type ModelSettings, type RepoModelStatus } from "./model-settings";
import type { RetrainInfo } from "./model-settings";

export interface GlobalModelStatus {
  name: string;
  /** The version serving the newest global score of this installation; null: none yet. */
  version: string | null;
  serving_since: string | null;
  /** The latest health check of each repository the global model serves, by status. */
  statuses: Record<HealthStatus, number>;
  /** The newest day any of them was checked; null: never. */
  checked: string | null;
}

export interface ModelPage {
  settings: ModelSettings;
  global: GlobalModelStatus;
  repos: RepoModelStatus[];
}

/** How far back the newest score of a repository is looked for. */
const SCORED_DAYS = 90;

interface Row {
  repo: string;
  model_version: string | null;
  serving_since: Date | string | null;
  day: Date | string | null;
  status: HealthStatus | null;
  reasons: string[] | null;
  live_skill: number | string | null;
  validation_skill: number | string | null;
  live_calibration_error: number | string | null;
  n_outcomes: number | string | null;
  prediction_psi: number | string | null;
  last_retrain_day: Date | string | null;
  last_retrain_reason: "schedule" | "drift" | null;
}

const SQL = `
WITH names AS (
  SELECT full_name AS repo FROM repos WHERE tenant_id = $1
  UNION
  SELECT DISTINCT repo FROM model_health WHERE tenant_id = $1 AND day > current_date - $2::int
),
latest AS (
  SELECT DISTINCT ON (s.repo) s.repo, s.model_version
    FROM score_results s
   WHERE s.tenant_id = $1 AND s.model_version IS NOT NULL AND s.scored_at > now() - make_interval(days => $2)
   ORDER BY s.repo, s.scored_at DESC
),
health AS (
  SELECT DISTINCT ON (h.repo) h.repo, h.day, h.status, h.reasons, h.live_skill, h.validation_skill,
         h.live_calibration_error, h.n_outcomes, h.prediction_psi
    FROM model_health h
   WHERE h.tenant_id = $1
   ORDER BY h.repo, h.day DESC, h.computed_at DESC
),
retrain AS (
  SELECT DISTINCT ON (h.repo) h.repo, h.day AS last_retrain_day, h.retrain_reason AS last_retrain_reason
    FROM model_health h
   WHERE h.tenant_id = $1 AND h.retrain_reason IS NOT NULL
   ORDER BY h.repo, h.day DESC
)
SELECT r.repo, l.model_version,
       (SELECT min(s.scored_at) FROM score_results s
         WHERE s.tenant_id = $1 AND s.repo = r.repo AND s.model_version = l.model_version) AS serving_since,
       h.day, h.status, h.reasons, h.live_skill, h.validation_skill, h.live_calibration_error, h.n_outcomes,
       h.prediction_psi, t.last_retrain_day, t.last_retrain_reason
  FROM names r
  LEFT JOIN latest l ON l.repo = r.repo
  LEFT JOIN health h ON h.repo = r.repo
  LEFT JOIN retrain t ON t.repo = r.repo
 ORDER BY lower(r.repo)
 LIMIT 5000`;

const num = (v: number | string | null): number | null => (v === null || v === undefined ? null : Number(v));
const dayOf = (v: Date | string | null): string | null =>
  v === null || v === undefined ? null : typeof v === "string" ? v.slice(0, 10) : v.toISOString().slice(0, 10);
const isoOf = (v: Date | string | null): string | null => (v === null || v === undefined ? null : new Date(v).toISOString());

export function toRepoStatus(r: Row): RepoModelStatus {
  const parsed = r.model_version ? parseModelVersion(r.model_version) : null;
  return {
    repo: r.repo,
    model_version: r.model_version,
    own_model: parsed?.scope === "repo",
    serving_since: isoOf(r.serving_since),
    health:
      r.status && r.day
        ? {
            day: dayOf(r.day)!,
            status: r.status,
            reasons: r.reasons ?? [],
            live_skill: num(r.live_skill),
            validation_skill: num(r.validation_skill),
            live_calibration_error: num(r.live_calibration_error),
            n_outcomes: Number(r.n_outcomes ?? 0),
            prediction_psi: num(r.prediction_psi),
          }
        : null,
    last_retrain:
      r.last_retrain_day && r.last_retrain_reason ? { day: dayOf(r.last_retrain_day)!, reason: r.last_retrain_reason } : null,
  };
}

export function globalStatus(repos: RepoModelStatus[]): GlobalModelStatus {
  const served = repos.filter((r) => r.model_version && !r.own_model);
  const statuses: Record<HealthStatus, number> = { ok: 0, warn: 0, drift: 0, insufficient_data: 0 };
  let checked: string | null = null;
  for (const r of served) {
    if (!r.health) continue;
    statuses[r.health.status]++;
    if (!checked || r.health.day > checked) checked = r.health.day;
  }
  // The newest global version among the repositories it serves, and when it first served one of them.
  const versionOf = (r: RepoModelStatus) => {
    const p = parseModelVersion(r.model_version);
    return p && p.name === GLOBAL_MODEL ? p.version : null;
  };
  const newest =
    served
      .map(versionOf)
      .filter((v): v is string => v !== null)
      .sort((a, b) => Number(b) - Number(a) || b.localeCompare(a))[0] ?? null;
  const since = served
    .filter((r) => newest !== null && versionOf(r) === newest && r.serving_since)
    .map((r) => r.serving_since!)
    .sort()[0];
  return { name: GLOBAL_MODEL, version: newest, serving_since: since ?? null, statuses, checked };
}

/**
 * Lay finished "Retrain now" requests (ADR 0043) over the health check's last retrain: a request that ran
 * (done or failed: a run was started) on a later day than the last automatic one becomes the repo's last
 * retrain, reason manual. A refused request trained nothing and changes nothing.
 */
export function withManualRetrains(repos: RepoModelStatus[], info: RetrainInfo | null): RepoModelStatus[] {
  if (!info) return repos;
  return repos.map((r) => {
    const req = info.latest[r.repo];
    if (!req || !req.handled_at || (req.status !== "done" && req.status !== "failed")) return r;
    const day = req.handled_at.slice(0, 10);
    return !r.last_retrain || day > r.last_retrain.day ? { ...r, last_retrain: { day, reason: "manual" } } : r;
  });
}

/** Everything the Model section shows, in one read-only transaction. */
export function readModelPage(tenantId: string, connector?: Connector): Promise<ModelPage> {
  return withTenant(
    tenantId,
    async (q) => {
      const [stored] = await q<{ rules: unknown; config: unknown }>(
        "SELECT rules, config FROM tenant_settings WHERE tenant_id = $1",
        [tenantId],
      );
      const rows = await q<Row>(SQL, [tenantId, SCORED_DAYS]);
      const repos = rows.map(toRepoStatus);
      return { settings: fromStored(stored?.rules, stored?.config), global: globalStatus(repos), repos };
    },
    { readOnly: true, connector },
  );
}
