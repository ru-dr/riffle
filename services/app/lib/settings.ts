// An installation's settings in Postgres (tenant_settings, repos.enabled, tenants.ai_review;
// migration 20261207000001, ADR 0036), and who may change them. Every query goes through withTenant,
// so row-level security keeps each read and write inside the one installation. The values, their
// checks and the preview are in settings-model.ts (pure, shared with the browser).
import { withTenant, type Connector } from "./db";
import type { Config } from "./github";
import type { Installation, Session } from "./session";
import { mergeOrgRules, toDriftPatch, type ModelInput } from "./model-settings";
import {
  DEFAULTS,
  fromOrgConfig,
  mergeOrgConfig,
  prCommentFrom,
  RECENT_DAYS,
  riffleModeOf,
  toPrOutputPatch,
  type PrComment,
  type RiffleMode,
  type PreviewPr,
  type PreviewRepo,
  type RankingSettings,
  type SettingsInput,
} from "./settings-model";

export interface StoredSettings {
  settings: RankingSettings;
  /** org_config mode: active, shadow (nothing posted to GitHub) or off. */
  riffleMode: RiffleMode;
  /** false: no row yet, the defaults are in force. */
  saved: boolean;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface SettingsPage {
  /** false: the installation is not registered yet (no tenants row), so nothing can be saved. */
  registered: boolean;
  stored: StoredSettings;
  aiReview: boolean;
  prComment: PrComment;
  repos: PreviewRepo[];
  prs: PreviewPr[];
}

/** The queue's "open" rule (lib/queries.ts openQueue): scored in the last 60 days and not closed. */
const OPEN_DAYS = 60;
const PREVIEW_LIMIT = 5000;

export function readStored(tenantId: string, connector?: Connector): Promise<StoredSettings> {
  return withTenant(
    tenantId,
    (q) =>
      q<{ config: unknown; updated_at: Date; updated_by: string }>(
        "SELECT config, updated_at, updated_by FROM tenant_settings WHERE tenant_id = $1",
        [tenantId],
      ),
    { readOnly: true, connector },
  ).then(([r]) => toStored(r));
}

function toStored(r: { config: unknown; updated_at: Date; updated_by: string } | undefined): StoredSettings {
  return r
    ? {
        settings: fromOrgConfig(r.config),
        riffleMode: riffleModeOf(r.config),
        saved: true,
        updated_at: new Date(r.updated_at),
        updated_by: r.updated_by,
      }
    : { settings: DEFAULTS, riffleMode: riffleModeOf(null), saved: false, updated_at: null, updated_by: null };
}

/** The account's mode, for the queue and PR pages' notice. Decoration: a failed read is reported as active, as the
 * scorer then scores and the app posts as usual. */
export function readMode(tenantId: string, connector?: Connector): Promise<RiffleMode> {
  return withTenant(
    tenantId,
    (q) => q<{ config: unknown }>("SELECT config FROM tenant_settings WHERE tenant_id = $1", [tenantId]),
    { readOnly: true, connector },
  ).then(
    ([r]) => riffleModeOf(r?.config),
    (e) => {
      console.error(JSON.stringify({ level: "error", msg: "mode read failed", tenant_id: tenantId, error: String(e) }));
      return riffleModeOf(null);
    },
  );
}

/** Everything the Settings page shows, in one read-only transaction. */
export function readSettingsPage(tenantId: string, connector?: Connector): Promise<SettingsPage> {
  return withTenant(
    tenantId,
    async (q) => {
      const [tenant] = await q<{ ai_review: boolean }>("SELECT ai_review FROM tenants WHERE tenant_id = $1", [tenantId]);
      const [row] = await q<{ config: unknown; updated_at: Date; updated_by: string }>(
        "SELECT config, updated_at, updated_by FROM tenant_settings WHERE tenant_id = $1",
        [tenantId],
      );
      // first_ranked_at orders the free plan's ranked repositories as the scorer does (plans.py).
      const repos = await q<PreviewRepo & { repo_id: string; added_at: Date; first_ranked_at: Date | null }>(
        `SELECT r.repo_id, r.full_name, r.enabled, r.added_at,
                (SELECT min(s.scored_at) FROM score_results s
                  WHERE s.tenant_id = r.tenant_id AND s.repo = r.full_name
                    AND (s.unranked_reason IS NULL OR s.unranked_reason NOT IN ('plan_limit', 'repo_disabled', 'mode_off'))) AS first_ranked_at
           FROM repos r WHERE r.tenant_id = $1 ORDER BY lower(r.full_name) LIMIT 5000`,
        [tenantId],
      );
      // The latest prediction of each PR scored in the last 90 days: the open ones are previewed, all
      // of them are the bands' peers (the scorer's RECENT, recomputed under the form's ranking mode).
      const prs = await q<PreviewPr>(
        `SELECT latest.repo, latest.pr_number, latest.p_lands_clean, latest.p_lands_after_rework, latest.p_label_bad,
                latest.scored_at > now() - make_interval(days => $3) AND NOT EXISTS (
                  SELECT 1 FROM mined_prs m
                   WHERE m."tenant_id" = $1 AND m."repo" = latest.repo AND m."pr_number" = latest.pr_number
                     AND m."closed_at" IS NOT NULL) AS open
           FROM (
             SELECT DISTINCT ON (s.repo, s.pr_number) s.repo, s.pr_number, s.p_lands_clean, s.p_lands_after_rework,
                    (s.predictions ->> 'p_label_bad')::double precision AS p_label_bad, s.scored_at
               FROM score_results s
              WHERE s.tenant_id = $1 AND s.scored_at > now() - make_interval(days => $2)
                AND s.p_lands_clean IS NOT NULL AND s.p_lands_after_rework IS NOT NULL
              ORDER BY s.repo, s.pr_number, s.scored_at DESC
           ) latest
          ORDER BY latest.scored_at DESC
          LIMIT $4`,
        [tenantId, RECENT_DAYS, OPEN_DAYS, PREVIEW_LIMIT],
      );
      return {
        registered: !!tenant,
        stored: toStored(row),
        aiReview: !!tenant?.ai_review,
        prComment: prCommentFrom(row?.config),
        repos: repos.map((r) => ({
          repo_id: Number(r.repo_id),
          full_name: r.full_name,
          enabled: r.enabled,
          added_at: new Date(r.added_at).toISOString(),
          first_ranked_at: r.first_ranked_at ? new Date(r.first_ranked_at).toISOString() : null,
        })),
        prs: prs.map((p) => ({
          repo: p.repo,
          pr_number: Number(p.pr_number),
          p_lands_clean: Number(p.p_lands_clean),
          p_lands_after_rework: Number(p.p_lands_after_rework),
          p_label_bad: p.p_label_bad === null ? null : Number(p.p_label_bad),
          open: !!p.open,
        })),
      };
    },
    { readOnly: true, connector },
  );
}

export type SaveOutcome = "saved" | "not_registered";

/**
 * Write the settings in one transaction, as the tenant (row-level security): the org_config
 * document (merged into the stored one, keeping keys this page does not edit), the AI summary switch, and the on/off state of the repositories the form listed (a
 * repository added since the page loaded is left as it is).
 */
export function writeSettings(
  tenantId: string,
  input: SettingsInput & { model?: ModelInput },
  login: string,
  connector?: Connector,
): Promise<SaveOutcome> {
  return withTenant(
    tenantId,
    async (q) => {
      const [tenant] = await q("SELECT 1 FROM tenants WHERE tenant_id = $1 FOR UPDATE", [tenantId]);
      if (!tenant) return "not_registered";
      // Merge into the stored documents: only the keys this page edits change, so anything else
      // (monitoring.drift's other keys, other org_rules, keys added later) survives a save. The rules
      // column (org_rules, ADR 0037) is written only when the Model section offered model.lifecycle;
      // otherwise it is kept as stored.
      const [stored] = await q<{ config: unknown; rules: unknown }>(
        "SELECT config, rules FROM tenant_settings WHERE tenant_id = $1 FOR UPDATE",
        [tenantId],
      );
      const extra = {
        ...(input.model?.drift ? toDriftPatch(input.model.drift) : {}),
        ...(input.prComment ? toPrOutputPatch(input.prComment) : {}),
      };
      const config = mergeOrgConfig(
        stored?.config,
        input.settings,
        Object.keys(extra).length ? extra : undefined,
        input.riffleMode,
      );
      const rules = input.model?.lifecycle ? mergeOrgRules(stored?.rules, input.model.lifecycle) : (stored?.rules ?? null);
      await q(
        `INSERT INTO tenant_settings (tenant_id, config, rules, updated_at, updated_by) VALUES ($1, $2::jsonb, $3::jsonb, now(), $4)
         ON CONFLICT (tenant_id) DO UPDATE SET config = EXCLUDED.config, rules = EXCLUDED.rules, updated_at = now(),
           updated_by = EXCLUDED.updated_by`,
        [tenantId, JSON.stringify(config), rules === null ? null : JSON.stringify(rules), login],
      );
      await q("UPDATE tenants SET ai_review = $2, updated_at = now() WHERE tenant_id = $1 AND ai_review IS DISTINCT FROM $2", [
        tenantId,
        input.aiReview,
      ]);
      if (input.reposShown.length)
        await q(
          `UPDATE repos SET enabled = (repo_id = ANY($3::bigint[]))
            WHERE tenant_id = $1 AND repo_id = ANY($2::bigint[]) AND enabled IS DISTINCT FROM (repo_id = ANY($3::bigint[]))`,
          [tenantId, input.reposShown, input.reposOn],
        );
      return "saved";
    },
    { connector },
  );
}

// ---- who may change them

export type AdminCheck =
  | { admin: true; as: "owner" | "org_admin" }
  | { admin: false; why: "not_owner" | "not_admin" | "unverified" };

type Fetch = typeof fetch;

/**
 * Whether the signed-in user administers the installation's account, asked of GitHub with the
 * user's own token: a personal account's owner is the account itself; for an organisation,
 * GET /user/memberships/orgs/{org} must say state active, role admin. That call needs the App's
 * "Members" organisation permission (read); without it GitHub answers 403 and the user is told
 * Riffle could not check ("unverified"), never let in. Any other failure also refuses.
 */
export async function canAdminister(
  c: Config,
  session: Pick<Session, "token" | "user">,
  inst: Installation,
  f: Fetch = fetch,
): Promise<AdminCheck> {
  if (inst.account_type === "User") {
    return session.user.login.toLowerCase() === inst.account_login.toLowerCase()
      ? { admin: true, as: "owner" }
      : { admin: false, why: "not_owner" };
  }
  try {
    const r = await f(`${c.apiUrl}/user/memberships/orgs/${encodeURIComponent(inst.account_login)}`, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${session.token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "riffle-dashboard",
      },
      cache: "no-store",
    });
    if (r.status === 404) return { admin: false, why: "not_admin" };
    if (!r.ok) return { admin: false, why: "unverified" };
    const m = (await r.json()) as { state?: string; role?: string };
    return m.state === "active" && m.role === "admin" ? { admin: true, as: "org_admin" } : { admin: false, why: "not_admin" };
  } catch {
    return { admin: false, why: "unverified" };
  }
}
