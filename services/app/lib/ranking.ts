// The queue's order. Pure, so it is tested without a database (tests/ranking.test.ts).
//
// rank_score is comparable only within one ranking mode (ADR 0019): merge_first is
// p_lands_clean + 0.6 x p_lands_after_rework ("likely to land, clean": first), risk_first is
// p_merge x p_label_bad ("likely to merge and break something": first). The installation picks the
// mode on the Settings page (ADR 0036); higher is reviewed sooner in both.
// The queue is therefore split by rank_mode, each part sorted by rank_score, highest first.
// Unranked PRs are never dropped (fail open): they follow the ranked ones with their reason.

export type RankMode = "merge_first" | "risk_first" | "custom";
export type RankBand = "senior_recommended" | "review_first" | "standard";
export type UnrankedReason =
  | "model_unavailable"
  | "not_outside_contributor"
  | "scoring_failed"
  | "invalid_input"
  | "plan_limit"
  | "repo_disabled"
  | "mode_off";

/** One row of score_results, the columns the dashboard shows (contracts/score_result.schema.json). */
export interface Score {
  delivery_id: string;
  repo: string;
  pr_number: number;
  head_sha: string;
  trigger: string | null;
  p_lands_clean: number | null;
  p_lands_after_rework: number | null;
  p_goes_nowhere: number | null;
  rank_score: number | null;
  rank_mode: RankMode | null;
  rank_band: RankBand | null;
  model_version: string | null;
  miner_version: string | null;
  unranked_reason: UnrankedReason | null;
  explanation: string | null;
  scored_at: Date;
}

export const MODE_ORDER: RankMode[] = ["merge_first", "risk_first", "custom"];

export const MODE_LABEL: Record<RankMode, string> = {
  merge_first: "Likely to land first",
  risk_first: "Riskiest first",
  custom: "Custom order",
};

export const BAND_LABEL: Record<RankBand, string> = {
  senior_recommended: "Senior review",
  review_first: "Review first",
  standard: "Standard",
};

export const UNRANKED_LABEL: Record<UnrankedReason, string> = {
  model_unavailable: "No model available yet",
  not_outside_contributor: "Not scored: author is a maintainer",
  scoring_failed: "Scoring failed",
  invalid_input: "Could not read this PR's features",
  plan_limit: "Outside the free plan's 5 repositories",
  repo_disabled: "Ranking turned off for this repository",
  mode_off: "Riffle is off for this account",
};

export function isRanked(s: Score): boolean {
  return s.rank_score !== null && s.rank_mode !== null && s.unranked_reason === null;
}

export interface QueueGroup {
  mode: RankMode;
  items: Score[];
}

export interface Queue {
  ranked: QueueGroup[];
  unranked: Score[];
}

const time = (d: Date) => d.getTime();
const byPr = (a: Score, b: Score) => a.repo.localeCompare(b.repo) || a.pr_number - b.pr_number;

/** Keep the latest score of each PR (the query already does; this guards against duplicates). */
export function latestPerPr(rows: Score[]): Score[] {
  const out = new Map<string, Score>();
  for (const r of rows) {
    const k = `${r.repo}#${r.pr_number}`;
    const seen = out.get(k);
    if (!seen || time(r.scored_at) > time(seen.scored_at)) out.set(k, r);
  }
  return [...out.values()];
}

/**
 * Ranked rows grouped by rank_mode (in MODE_ORDER), each sorted by rank_score descending; ties
 * go to the PR that has waited longest (earliest scored_at), then by repo and number so the order
 * is stable. Unranked rows follow, most recent first.
 */
export function buildQueue(rows: Score[]): Queue {
  const latest = latestPerPr(rows);
  const groups = new Map<RankMode, Score[]>();
  const unranked: Score[] = [];
  for (const r of latest) {
    if (!isRanked(r)) {
      unranked.push(r);
      continue;
    }
    const mode = r.rank_mode as RankMode;
    groups.set(mode, [...(groups.get(mode) ?? []), r]);
  }
  const ranked = MODE_ORDER.filter((m) => groups.has(m)).map((mode) => ({
    mode,
    items: (groups.get(mode) ?? []).sort(
      (a, b) =>
        (b.rank_score as number) - (a.rank_score as number) ||
        time(a.scored_at) - time(b.scored_at) ||
        byPr(a, b),
    ),
  }));
  unranked.sort((a, b) => time(b.scored_at) - time(a.scored_at) || byPr(a, b));
  return { ranked, unranked };
}

/** "0.42" → "42%"; null stays visibly unknown, never 0. */
export function pct(p: number | null): string {
  return p === null ? "–" : `${Math.round(p * 100)}%`;
}
