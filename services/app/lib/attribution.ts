// The full attribution of one score (contracts/explanation.schema.json `attribution`, ADR 0035), and the PR
// page's waterfall of it. No React here, so all of it is unit-tested (tests/attribution.test.ts).
// The parts add up (base + top parts + other + blend = final); a payload that does not is treated as absent.

export const OUTCOMES = ["p_lands_clean", "p_lands_after_rework", "p_goes_nowhere"] as const;
export type Outcome = (typeof OUTCOMES)[number];
export const PART_KEYS = ["rank", ...OUTCOMES] as const;
export type PartKey = (typeof PART_KEYS)[number];
export type Point = Record<PartKey, number>;

export const GROUP_IDS = ["size", "tests", "history", "author", "checks", "text", "other"] as const;
export type GroupId = (typeof GROUP_IDS)[number];

export const GROUP_SHORT: Record<GroupId, string> = {
  size: "Size and spread",
  tests: "Tests",
  history: "Repo and file history",
  author: "Author",
  checks: "CI, scanners, deps",
  text: "Title and intent",
  other: "Other",
};

export const OUTCOME_LABEL: Record<Outcome, string> = {
  p_lands_clean: "Lands clean",
  p_lands_after_rework: "After rework",
  p_goes_nowhere: "Goes nowhere",
};

export interface FeaturePart extends Point {
  feature: string;
  label: string;
  group: GroupId;
  /** As the model saw it; null when unknown (null is not 0). */
  value: number | string | boolean | null;
  display: string;
}

export interface GroupPart extends Point {
  group: GroupId;
  label: string;
  count: number;
}

export interface Every {
  feature: string[];
  group: GroupId[];
  rank: number[];
}

export interface Attribution {
  base: Point;
  member: Point;
  final: Point;
  features: FeaturePart[];
  other: Point & { count: number };
  blend: Point;
  groups: GroupPart[];
  all: Every;
  n_features: number;
}

const TOLERANCE = 1e-4;

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function point(v: unknown): Point | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (!PART_KEYS.every((k) => finite(o[k]))) return null;
  return {
    rank: o.rank as number,
    p_lands_clean: o.p_lands_clean as number,
    p_lands_after_rework: o.p_lands_after_rework as number,
    p_goes_nowhere: o.p_goes_nowhere as number,
  };
}

const isGroup = (v: unknown): v is GroupId => typeof v === "string" && (GROUP_IDS as readonly string[]).includes(v);

function featurePart(v: unknown): FeaturePart | null {
  const p = point(v);
  if (!p) return null;
  const o = v as Record<string, unknown>;
  const value = o.value;
  if (
    typeof o.feature !== "string" ||
    !o.feature ||
    !isGroup(o.group) ||
    !(value === null || ["number", "string", "boolean"].includes(typeof value))
  ) {
    return null;
  }
  const label = typeof o.label === "string" && o.label ? o.label : o.feature;
  const display = typeof o.display === "string" && o.display ? o.display : value === null ? "unknown" : String(value);
  return { ...p, feature: o.feature, label, group: o.group, value: value as FeaturePart["value"], display };
}

function every(v: unknown, features: FeaturePart[]): Every | null {
  if (v === undefined || v === null) {
    // Not in the payload: the top features alone (the waterfall then has fewer to name).
    return { feature: features.map((f) => f.feature), group: features.map((f) => f.group), rank: features.map((f) => f.rank) };
  }
  if (typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const { feature, group, rank } = o;
  if (!Array.isArray(feature) || !Array.isArray(group) || !Array.isArray(rank)) return null;
  if (feature.length !== group.length || feature.length !== rank.length) return null;
  if (!feature.every((f) => typeof f === "string" && f) || !group.every(isGroup) || !rank.every(finite)) return null;
  return { feature: feature as string[], group: group as GroupId[], rank: rank as number[] };
}

/** A database value to an Attribution; null when absent, malformed, or when its parts do not add up. */
export function parseAttribution(raw: unknown): Attribution | null {
  let v = raw;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return null;
    }
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const base = point(o.base);
  const member = point(o.member);
  const final = point(o.final);
  const blend = point(o.blend);
  const other = point(o.other);
  if (!base || !member || !final || !blend || !other) return null;
  const otherCount = (o.other as Record<string, unknown>).count;
  if (!Number.isInteger(otherCount) || (otherCount as number) < 0) return null;
  if (!Array.isArray(o.features) || !Array.isArray(o.groups) || !Number.isInteger(o.n_features)) return null;
  const features = o.features.map(featurePart);
  if (features.some((f) => f === null)) return null;
  const groups: GroupPart[] = [];
  for (const g of o.groups) {
    const p = point(g);
    const r = g as Record<string, unknown>;
    if (!p || !isGroup(r.group) || typeof r.label !== "string" || !Number.isInteger(r.count)) return null;
    groups.push({ ...p, group: r.group, label: r.label, count: r.count as number });
  }
  const all = every(o.all, features as FeaturePart[]);
  if (!all) return null;
  const a: Attribution = {
    base,
    member,
    final,
    features: features as FeaturePart[],
    other: { ...other, count: otherCount as number },
    blend,
    groups,
    all,
    n_features: o.n_features as number,
  };
  return addsUp(a) ? a : null;
}

/** base + top features + other + blend = final, for the rank and every outcome. */
export function addsUp(a: Attribution): boolean {
  return PART_KEYS.every((k) => {
    const total = a.base[k] + a.features.reduce((s, f) => s + f[k], 0) + a.other[k] + a.blend[k];
    return Math.abs(total - a.final[k]) <= TOLERANCE;
  });
}

// ------------------------------------------------------------------ words

/** A signed part of the rank, as the rank itself is shown (0.61): 0.0412 -> "+0.041", tiny ones "±0.000". */
export function signed(v: number, digits = 3): string {
  const s = Math.abs(v).toFixed(digits);
  if (Number(s) === 0) return `±${s}`;
  return `${v > 0 ? "+" : "−"}${s}`;
}

const lower = (s: string) => (s.length > 1 && s[1] === s[1].toLowerCase() ? s[0].toLowerCase() + s.slice(1) : s);

/** One sentence, from the numbers alone (no LLM), that says why the PR ranks where it does. */
export function plainSentence(a: Attribution): string {
  const up = a.features.filter((f) => f.rank > 0).slice(0, 2);
  const down = a.features.filter((f) => f.rank < 0).slice(0, 1);
  const name = (f: FeaturePart) => `${lower(f.label)} (${f.display}, ${signed(f.rank)})`;
  const dir = a.final.rank >= a.base.rank ? "above" : "below";
  let s = `Ranks ${a.final.rank.toFixed(2)}, ${dir} the ${a.base.rank.toFixed(2)} a typical PR starts at`;
  if (up.length) s += `; raised most by ${up.map(name).join(" and ")}`;
  if (down.length) s += `${up.length ? "," : ";"} held back most by ${name(down[0])}`;
  return `${s}.`;
}

// ------------------------------------------------------------------ the waterfall

export interface Step {
  key: string;
  label: string;
  /** This PR's value, as shown; empty for the aggregated rows. */
  display: string;
  group: GroupId | null;
  /** The part of the rank, and the running total before and after it. */
  rank: number;
  from: number;
  to: number;
}

export interface Waterfall {
  start: number;
  steps: Step[];
  end: number;
}

/** How many inputs the waterfall names; the rest are one row. */
export const WATERFALL_NAMED = 12;
/** Inputs named in the short drivers list above the waterfall; the rest fold into "N other inputs". */
export const DRIVERS_NAMED = 8;

/**
 * The rank built up from a typical PR's: the `named` largest inputs, the other inputs together, then the rest of
 * the blend and calibration. Each step carries its running total, so the last one ends at the final rank.
 */
export function waterfall(a: Attribution, named = WATERFALL_NAMED): Waterfall {
  const top = [...a.features].sort((p, q) => Math.abs(q.rank) - Math.abs(p.rank)).slice(0, named);
  const shown = new Set(top.map((f) => f.feature));
  const rest = a.features.filter((f) => !shown.has(f.feature));
  const otherRank = a.other.rank + rest.reduce((s, f) => s + f.rank, 0);
  const steps: Step[] = [];
  let at = a.base.rank;
  const push = (key: string, label: string, display: string, group: GroupId | null, rank: number) => {
    steps.push({ key, label, display, group, rank, from: at, to: at + rank });
    at += rank;
  };
  for (const f of top) push(f.feature, f.label, f.display, f.group, f.rank);
  push("other", `${Math.max(0, a.n_features - top.length)} other inputs`, "", null, otherRank);
  push("blend", "Other members and calibration", "", null, a.blend.rank);
  return { start: a.base.rank, steps, end: a.final.rank };
}
