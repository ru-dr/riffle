// How a score's number and band were made, restated from the scorer (services/scorer/scorer/ranking.py
// and models.py) with this score's own values. Pure, so it is tested (tests/explain.test.ts).
// If the scorer's rule changes, change this file with it.
import type { RankBand, Score } from "./ranking";
import { DEFAULTS, type RankingSettings } from "./settings-model";

/** services/scorer/scorer/ranking.py; the band defaults are org_config's (lib/settings-model.ts). */
export const REWORK_WEIGHT = 0.6;
export const SENIOR_TOP = DEFAULTS.seniorTop;
export const REVIEW_TOP = DEFAULTS.reviewTop;
export const MIN_SCORES_FOR_BANDS = DEFAULTS.minScored;
export const RECENT_DAYS = 90;
export const RECENT_LIMIT = 1000;
export const GLOBAL_MODEL = "riffle-outcome-setup-g";

export interface ModelInfo {
  name: string;
  version: string | null;
  bundle: string | null;
  /** The repo's own model (trained on its PRs) or the global one. */
  scope: "repo" | "global" | "unknown";
}

/** "riffle-outcome-setup-g/7/new_repos" → its parts. */
export function parseModelVersion(v: string | null): ModelInfo | null {
  if (!v) return null;
  const [name, version = null, bundle = null] = v.split("/");
  const scope = name === GLOBAL_MODEL ? "global" : name.startsWith("riffle-outcome-") ? "repo" : "unknown";
  return { name, version, bundle, scope };
}

/** "Own v2" or "Global v4" (the Repositories table's words); the full name goes in a title. */
export function modelShort(v: string | null): string | null {
  const m = parseModelVersion(v);
  if (!m) return null;
  const who = m.scope === "repo" ? "Own" : m.scope === "global" ? "Global" : m.name;
  return m.version ? `${who} v${m.version}` : who;
}

/** A commit's short sha, or null when it is missing or all zeros (no real commit). */
export function shortSha(sha: string | null | undefined): string | null {
  return sha && !/^0+$/.test(sha) ? sha.slice(0, 7) : null;
}

export interface BandContext {
  /** Other PRs' latest rank scores in the repo, the ones the band was cut from. */
  compared: number;
  /** How many of them scored higher than this PR. */
  above: number;
  /** above / compared; null when fewer than the settings' minimum. */
  fractionAbove: number | null;
  /** The band the scorer's rule gives for these numbers. */
  band: RankBand;
}

/**
 * The scorer's band rule (ranking.band), on the other PRs' scores as they were when this PR was
 * scored, with the installation's band settings (the defaults when none are saved).
 */
export function bandContext(
  score: number,
  recent: number[],
  s: Pick<RankingSettings, "seniorTop" | "reviewTop" | "minScored"> = DEFAULTS,
): BandContext {
  const above = recent.filter((r) => r > score).length;
  if (recent.length < s.minScored || recent.length === 0)
    return { compared: recent.length, above, fractionAbove: null, band: "standard" };
  const f = above / recent.length;
  return {
    compared: recent.length,
    above,
    fractionAbove: f,
    band: f < s.seniorTop ? "senior_recommended" : f < s.reviewTop ? "review_first" : "standard",
  };
}

export interface RiskTerms {
  merge: number;
  /** p(reverted or hotfixed | merged), recovered from the stored rank: rank_score / p_merge. */
  bad: number | null;
}

/** The risk_first rank: p_merge x p_label_bad. Null when the score is unranked. */
export function riskTerms(s: Pick<Score, "p_lands_clean" | "p_lands_after_rework" | "rank_score">): RiskTerms | null {
  if (s.p_lands_clean === null || s.p_lands_after_rework === null || s.rank_score === null) return null;
  const merge = Math.min(1, s.p_lands_clean + s.p_lands_after_rework);
  return { merge, bad: merge > 0 ? Math.min(1, s.rank_score / merge) : null };
}

export interface RankTerms {
  clean: number;
  rework: number;
  /** rework × REWORK_WEIGHT */
  reworkWeighted: number;
  /** clean + weighted rework, clipped to [0, 1]: equals rank_score. */
  total: number;
}

/** The merge_first rank: p_lands_clean + 0.6 × p_lands_after_rework. Null when the score is unranked. */
export function rankTerms(s: Pick<Score, "p_lands_clean" | "p_lands_after_rework">): RankTerms | null {
  if (s.p_lands_clean === null || s.p_lands_after_rework === null) return null;
  const reworkWeighted = REWORK_WEIGHT * s.p_lands_after_rework;
  return {
    clean: s.p_lands_clean,
    rework: s.p_lands_after_rework,
    reworkWeighted,
    total: Math.min(1, Math.max(0, s.p_lands_clean + reworkWeighted)),
  };
}

/** 0.4123 → "0.41" */
export const n2 = (x: number) => x.toFixed(2);
