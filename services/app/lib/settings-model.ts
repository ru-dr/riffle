// An installation's editable settings (ADR 0036): the values, their bounds and defaults, the form's
// parsing and checks, the org_config document stored in tenant_settings, and the band preview. Pure
// (no database, no Node APIs), so the settings form runs it in the browser and tests run it as is.
//
// contracts/org_config.schema.json is the source of truth: the bounds and defaults below restate
// its ranking.mode, rank_bands.percentile.*_top_fraction and rank_bands.min_scored_prs, and
// tests/settings.test.ts fails if they drift apart. The scorer applies the same values
// (services/scorer/scorer/settings.py, ranking.py).

export const ORG_CONFIG_VERSION = "5.4";

export type RankingMode = "merge_first" | "risk_first";
export const RANKING_MODES: RankingMode[] = ["merge_first", "risk_first"];

export interface RankingSettings {
  mode: RankingMode;
  /** Share of a repository's recent ranks placed in senior_recommended, 0..1. */
  seniorTop: number;
  /** Share placed in review_first or above, 0..1, at least seniorTop. */
  reviewTop: number;
  /** Other PRs scored in the repository (90 days, same mode) before bands start. */
  minScored: number;
}

export const DEFAULTS: RankingSettings = { mode: "merge_first", seniorTop: 0.05, reviewTop: 0.2, minScored: 20 };

export const BOUNDS = {
  fraction: { min: 0, max: 1 },
  minScored: { min: 5, max: 500 },
} as const;

/** services/scorer/scorer/ranking.py */
export const REWORK_WEIGHT = 0.6;
export const RECENT_DAYS = 90;

export const MODE_TEXT: Record<RankingMode, { title: string; formula: string; body: string }> = {
  merge_first: {
    title: "Likely to land first",
    formula: `p(lands clean) + ${REWORK_WEIGHT} × p(lands after rework)`,
    body: "PRs most likely to be merged, cleanly, come first, so maintainers clear what is ready. Riffle's default.",
  },
  risk_first: {
    title: "Riskiest first",
    formula: "p(merged) × p(reverted or hotfixed | merged)",
    body: "PRs likely to be merged and then break something come first. The breakage model ranks only weakly so far, most of all on repositories it has not seen.",
  },
};

/** org_config `mode`: what Riffle does on GitHub. Never a model input (settings never change what the model sees). */
export type RiffleMode = "active" | "shadow" | "off";
export const RIFFLE_MODES: RiffleMode[] = ["active", "shadow", "off"];
export const DEFAULT_RIFFLE_MODE: RiffleMode = "active";

export const RIFFLE_MODE_TEXT: Record<RiffleMode, { title: string; line: string }> = {
  active: { title: "Active", line: "Ranks pull requests and posts the band to GitHub." },
  shadow: { title: "Shadow", line: "Ranks and learns as usual, but posts nothing to GitHub." },
  off: { title: "Off", line: "Lists pull requests unranked and posts nothing." },
};

/** The stored document's mode; missing or unknown is active, as the scorer reads it. */
export function riffleModeOf(doc: unknown): RiffleMode {
  const m = doc && typeof doc === "object" ? (doc as { mode?: unknown }).mode : undefined;
  return RIFFLE_MODES.includes(m as RiffleMode) ? (m as RiffleMode) : DEFAULT_RIFFLE_MODE;
}

/** The org_config document stored in tenant_settings.config: only the keys this page edits. */
export interface OrgConfigDoc {
  schema_version: string;
  ranking: { mode: RankingMode };
  rank_bands: {
    percentile: { senior_recommended_top_fraction: number; review_first_top_fraction: number };
    min_scored_prs: number;
  };
}

export function toOrgConfig(s: RankingSettings): OrgConfigDoc {
  return {
    schema_version: ORG_CONFIG_VERSION,
    ranking: { mode: s.mode },
    rank_bands: {
      percentile: { senior_recommended_top_fraction: s.seniorTop, review_first_top_fraction: s.reviewTop },
      min_scored_prs: s.minScored,
    },
  };
}

/** The stored org_config document with this page's keys set; every other key is kept. */
export function mergeOrgConfig(
  stored: unknown,
  s: RankingSettings,
  extra?: Record<string, unknown>,
  mode?: RiffleMode,
): Record<string, unknown> {
  const doc = mergeInto(isPlainObject(stored) ? stored : {}, {
    ...(toOrgConfig(s) as unknown as Record<string, unknown>),
    ...(mode ? { mode } : {}),
  });
  return extra ? mergeInto(doc, extra) : doc;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function mergeInto(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) out[k] = isPlainObject(v) && isPlainObject(base[k]) ? mergeInto(base[k], v) : v;
  return out;
}

/** A stored document back to settings; anything missing or out of bounds is its default (like the scorer). */
export function fromOrgConfig(doc: unknown): RankingSettings {
  const d = (doc && typeof doc === "object" ? doc : {}) as Partial<OrgConfigDoc>;
  const p = d.rank_bands?.percentile;
  const s: RankingSettings = {
    mode: RANKING_MODES.includes(d.ranking?.mode as RankingMode) ? (d.ranking?.mode as RankingMode) : DEFAULTS.mode,
    seniorTop: inFraction(p?.senior_recommended_top_fraction) ?? DEFAULTS.seniorTop,
    reviewTop: inFraction(p?.review_first_top_fraction) ?? DEFAULTS.reviewTop,
    minScored: inMinScored(d.rank_bands?.min_scored_prs) ?? DEFAULTS.minScored,
  };
  return s.seniorTop > s.reviewTop ? { ...s, seniorTop: DEFAULTS.seniorTop, reviewTop: DEFAULTS.reviewTop } : s;
}

const inFraction = (v: unknown) => (typeof v === "number" && v >= 0 && v <= 1 ? v : undefined);
const inMinScored = (v: unknown) =>
  typeof v === "number" && Number.isInteger(v) && v >= BOUNDS.minScored.min && v <= BOUNDS.minScored.max ? v : undefined;

// ---- the PR comment (org_config pr_output; posted by app-github, band only)

export type CommentBand = "senior_recommended" | "review_first" | "standard";
export const COMMENT_BANDS: CommentBand[] = ["senior_recommended", "review_first", "standard"];

export interface PrComment {
  enabled: boolean;
  bands: CommentBand[];
}

export const PR_COMMENT_DEFAULTS: PrComment = { enabled: false, bands: ["review_first", "senior_recommended"] };

/** pr_output of a stored document; anything missing or invalid is its default (as app-github reads it). */
export function prCommentFrom(doc: unknown): PrComment {
  const out = isPlainObject(doc) && isPlainObject(doc.pr_output) ? doc.pr_output : {};
  const bands = out.bands_with_comment;
  const valid = Array.isArray(bands) && bands.every((b) => COMMENT_BANDS.includes(b as CommentBand));
  return {
    enabled: out.post_comment === true && (valid || bands === undefined),
    bands: valid ? COMMENT_BANDS.filter((b) => (bands as unknown[]).includes(b)) : PR_COMMENT_DEFAULTS.bands,
  };
}

export const toPrOutputPatch = (c: PrComment) => ({ pr_output: { post_comment: c.enabled, bands_with_comment: c.bands } });

/** What the form sends. */
export interface SettingsInput {
  settings: RankingSettings;
  /** org_config mode; undefined: the form did not send it, and the stored one is kept. */
  riffleMode?: RiffleMode;
  aiReview: boolean;
  /** Absent when the form had no comment section: then the stored pr_output is kept. */
  prComment?: PrComment;
  /** Repository ids the form listed; only these change. */
  reposShown: number[];
  /** Of those, the ones left on. */
  reposOn: number[];
}

export type FieldErrors = Partial<
  Record<"riffle_mode" | "mode" | "senior_top" | "review_top" | "min_scored" | "repos" | "pr_comment", string>
>;

const MAX_REPOS = 5000;

/** Parse and check the form. Percentages arrive as 0..100; they are stored as fractions. */
export function parseForm(form: Pick<FormData, "get" | "getAll">): { ok: true; value: SettingsInput } | { ok: false; errors: FieldErrors } {
  const errors: FieldErrors = {};
  const rawRiffle = form.get("riffle_mode");
  const riffleMode = rawRiffle === null ? undefined : (String(rawRiffle) as RiffleMode);
  if (riffleMode !== undefined && !RIFFLE_MODES.includes(riffleMode)) errors.riffle_mode = "Choose Active, Shadow or Off.";
  const mode = String(form.get("mode") ?? "");
  if (!RANKING_MODES.includes(mode as RankingMode)) errors.mode = "Choose a ranking.";
  const pct = (name: string, field: "senior_top" | "review_top") => {
    const raw = String(form.get(name) ?? "").trim();
    const n = Number(raw);
    if (raw === "" || !Number.isFinite(n) || n < 0 || n > 100) {
      errors[field] = "Enter a share from 0 to 100%.";
      return NaN;
    }
    return Math.round(n * 100) / 10000; // two decimals of a percent
  };
  const seniorTop = pct("senior_top_pct", "senior_top");
  const reviewTop = pct("review_top_pct", "review_top");
  if (!errors.senior_top && !errors.review_top && seniorTop > reviewTop)
    errors.senior_top = "Senior review cannot cover more PRs than review first, which includes it.";
  const rawMin = String(form.get("min_scored") ?? "").trim();
  const minScored = Number(rawMin);
  if (rawMin === "" || !Number.isInteger(minScored) || minScored < BOUNDS.minScored.min || minScored > BOUNDS.minScored.max)
    errors.min_scored = `Enter a whole number from ${BOUNDS.minScored.min} to ${BOUNDS.minScored.max}.`;
  const ids = (name: string) => form.getAll(name).map((v) => Number(v));
  const reposShown = ids("repo_shown");
  const reposOn = ids("repo_on");
  if (
    reposShown.length > MAX_REPOS ||
    [...reposShown, ...reposOn].some((n) => !Number.isSafeInteger(n) || n <= 0) ||
    reposOn.some((n) => !reposShown.includes(n))
  )
    errors.repos = "The repository list could not be read. Reload the page and try again.";
  let prComment: PrComment | undefined;
  if (form.get("pr_comment_shown") !== null) {
    const raw = form.getAll("pr_comment_band").map(String);
    const enabled = form.get("pr_comment") === "on";
    if (raw.some((b) => !COMMENT_BANDS.includes(b as CommentBand)))
      errors.pr_comment = "The band list could not be read. Reload the page and try again.";
    else if (enabled && raw.length === 0) errors.pr_comment = "Choose at least one band, or turn comments off.";
    prComment = { enabled, bands: COMMENT_BANDS.filter((b) => raw.includes(b)) };
  }
  if (Object.keys(errors).length) return { ok: false, errors };
  return {
    ok: true,
    value: {
      settings: { mode: mode as RankingMode, seniorTop, reviewTop, minScored },
      ...(riffleMode !== undefined ? { riffleMode } : {}),
      aiReview: form.get("ai_review") === "on",
      ...(prComment ? { prComment } : {}),
      reposShown: [...new Set(reposShown)],
      reposOn: [...new Set(reposOn)],
    },
  };
}

export function sameSettings(a: RankingSettings, b: RankingSettings): boolean {
  return a.mode === b.mode && a.seniorTop === b.seniorTop && a.reviewTop === b.reviewTop && a.minScored === b.minScored;
}

// ---- the preview: what these settings would make of the open PRs

/** The latest prediction of one PR scored in the last RECENT_DAYS days. */
export interface PreviewPr {
  repo: string;
  pr_number: number;
  p_lands_clean: number;
  p_lands_after_rework: number;
  p_label_bad: number | null;
  /** Still open (the queue's rule): only these are counted; the others are the band's peers. */
  open: boolean;
}

export interface PreviewRepo {
  repo_id: number;
  full_name: string;
  enabled: boolean;
  added_at: string;
  /** When a PR of the repository was first ranked (not plan_limit or repo_disabled); null: never. */
  first_ranked_at: string | null;
}

export type PreviewBand = "senior_recommended" | "review_first" | "standard" | "repo_disabled" | "plan_limit";

export interface Preview {
  counts: Record<PreviewBand, number>;
  open: number;
  /** Repositories with open PRs that have too few scored PRs for bands yet. */
  reposBelowMinimum: number;
}

const clip = (x: number) => Math.min(1, Math.max(0, x));

/** services/scorer/scorer/ranking.py rank(): the score and the mode that made it. */
export function rankScore(mode: RankingMode, clean: number, rework: number, bad: number | null): number {
  if (mode === "risk_first" && bad !== null) return clip(clip(clean + rework) * bad);
  return clip(clean + REWORK_WEIGHT * rework);
}

/** services/scorer/scorer/ranking.py band(). */
export function bandOf(score: number, recent: number[], s: Pick<RankingSettings, "seniorTop" | "reviewTop" | "minScored">) {
  if (recent.length < s.minScored || recent.length === 0) return "standard" as const;
  const above = recent.filter((r) => r > score).length / recent.length;
  if (above < s.seniorTop) return "senior_recommended" as const;
  if (above < s.reviewTop) return "review_first" as const;
  return "standard" as const;
}

/**
 * The repositories the plan ranks, as services/scorer/scorer/plans.py: of those turned on, the ones
 * that had a PR ranked first, then the earliest added, up to maxRepos.
 */
export function rankedByPlan(repos: PreviewRepo[], on: Set<number>, maxRepos: number | null): Set<string> {
  const firstRanked = (r: PreviewRepo) => r.first_ranked_at ?? "\uffff";
  const enabled = repos
    .filter((r) => on.has(r.repo_id))
    .sort(
      (a, b) =>
        firstRanked(a).localeCompare(firstRanked(b)) || a.added_at.localeCompare(b.added_at) || a.repo_id - b.repo_id,
    );
  return new Set((maxRepos === null ? enabled : enabled.slice(0, maxRepos)).map((r) => r.full_name.toLowerCase()));
}

export function preview(
  prs: PreviewPr[],
  s: RankingSettings,
  repos: PreviewRepo[],
  on: Set<number>,
  maxRepos: number | null,
): Preview {
  const counts: Record<PreviewBand, number> = {
    senior_recommended: 0,
    review_first: 0,
    standard: 0,
    repo_disabled: 0,
    plan_limit: 0,
  };
  const off = new Set(repos.filter((r) => !on.has(r.repo_id)).map((r) => r.full_name.toLowerCase()));
  const ranked = rankedByPlan(repos, on, maxRepos);
  const byRepo = new Map<string, { pr: number; score: number }[]>();
  for (const p of prs) {
    const k = p.repo.toLowerCase();
    byRepo.set(k, [...(byRepo.get(k) ?? []), { pr: p.pr_number, score: rankScore(s.mode, p.p_lands_clean, p.p_lands_after_rework, p.p_label_bad) }]);
  }
  const below = new Set<string>();
  let open = 0;
  for (const p of prs) {
    if (!p.open) continue;
    open++;
    const k = p.repo.toLowerCase();
    if (off.has(k)) {
      counts.repo_disabled++;
      continue;
    }
    if (repos.length && !ranked.has(k)) {
      counts.plan_limit++;
      continue;
    }
    const peers = byRepo.get(k) ?? [];
    const score = peers.find((x) => x.pr === p.pr_number)?.score ?? 0;
    const recent = peers.filter((x) => x.pr !== p.pr_number).map((x) => x.score);
    if (recent.length < s.minScored) below.add(k);
    counts[bandOf(score, recent, s)]++;
  }
  return { counts, open, reposBelowMinimum: below.size };
}

/** 0.05 → "5", 0.125 → "12.5": a fraction as the percentage the form shows. */
export function asPct(f: number): string {
  return String(Math.round(f * 10000) / 100);
}
