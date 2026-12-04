// How a score's number and band were made, restated from the scorer (services/scorer/scorer/ranking.py
// and models.py) with this score's own values. Pure, so it is tested (tests/explain.test.ts).
// If the scorer's rule changes, change this file with it.
import type { RankBand, Score } from "./ranking";

/** services/scorer/scorer/ranking.py */
export const REWORK_WEIGHT = 0.6;
export const SENIOR_TOP = 0.05;
export const REVIEW_TOP = 0.2;
export const MIN_SCORES_FOR_BANDS = 20;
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

export interface BandContext {
  /** Other PRs' latest rank scores in the repo, the ones the band was cut from. */
  compared: number;
  /** How many of them scored higher than this PR. */
  above: number;
  /** above / compared; null when fewer than MIN_SCORES_FOR_BANDS. */
  fractionAbove: number | null;
  /** The band the scorer's rule gives for these numbers. */
  band: RankBand;
}

/** The scorer's band rule (ranking.band), on the other PRs' scores as they were when this PR was scored. */
export function bandContext(score: number, recent: number[]): BandContext {
  const above = recent.filter((r) => r > score).length;
  if (recent.length < MIN_SCORES_FOR_BANDS) return { compared: recent.length, above, fractionAbove: null, band: "standard" };
  const f = above / recent.length;
  return {
    compared: recent.length,
    above,
    fractionAbove: f,
    band: f < SENIOR_TOP ? "senior_recommended" : f < REVIEW_TOP ? "review_first" : "standard",
  };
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
