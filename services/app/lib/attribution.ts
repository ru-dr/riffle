// The full attribution of one score (contracts/explanation.schema.json `attribution`, ADR 0035), and
// the pure geometry of the PR page's attribution graph: every input on an outer ring, grouped by
// feature family, feeding group hubs, the three outcomes and the rank at the centre. No React here,
// so all of it is unit-tested (tests/attribution.test.ts).
//
// The parts add up: base + every top feature part + other + blend = final, for the rank and for each
// outcome probability. A payload that does not add up is treated as absent, never drawn wrong.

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

/** Short names for the ring, where space is tight. */
export const GROUP_TAG: Record<GroupId, string> = {
  size: "SIZE",
  tests: "TESTS",
  history: "HISTORY",
  author: "AUTHOR",
  checks: "CI & CHECKS",
  text: "INTENT",
  other: "OTHER",
};

/** A label in at most two lines of `width` characters, breaking at a space; the second is clipped. */
export function wrap(label: string, width: number): [string, string] {
  if (label.length <= width) return [label, ""];
  const cut = label.lastIndexOf(" ", width);
  const at = cut > width * 0.4 ? cut : width;
  const rest = label.slice(at).trim();
  return [label.slice(0, at).trim(), rest.length > width ? `${rest.slice(0, width - 1).trimEnd()}…` : rest];
}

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
    // Not in the payload: the top features alone (the graph then shows fewer dots).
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

/**
 * One sentence that says why the PR ranks where it does, from the numbers alone (no LLM): shown when
 * the optional AI summary is off or not written.
 */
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

// ------------------------------------------------------------------ the radial graph

export interface Node {
  i: number;
  feature: string;
  group: GroupId;
  rank: number;
  angle: number;
  x: number;
  y: number;
  /** Labelled: one of the top features. */
  named: FeaturePart | null;
}

export interface Hub {
  group: GroupId;
  label: string;
  count: number;
  part: GroupPart | null;
  /** The group's arc on the outer ring. */
  a0: number;
  a1: number;
  angle: number;
  x: number;
  y: number;
}

export interface Label {
  node: Node;
  side: "left" | "right";
  /** Where the text sits (its anchor) after spreading, and the leader's elbow. */
  x: number;
  y: number;
  elbowX: number;
  elbowY: number;
}

export interface OutcomeNode {
  outcome: Outcome;
  p: number;
  x: number;
  y: number;
  r: number;
}

export interface Radial {
  nodes: Node[];
  hubs: Hub[];
  labels: Label[];
  outcomes: OutcomeNode[];
  maxAbs: number;
}

export interface RadialSize {
  /** Outer ring, hub ring, outcome ring, core. */
  ring: number;
  hub: number;
  inner: number;
  core: number;
  /** Labels: their column distance from the centre and the space each needs vertically. */
  labelX: number;
  lineHeight: number;
  /** How many top features get a label. */
  named: number;
}

export const RADIAL: RadialSize = { ring: 232, hub: 164, inner: 84, core: 56, labelX: 276, lineHeight: 70, named: 12 };

const polar = (r: number, a: number) => ({ x: r * Math.cos(a), y: r * Math.sin(a) });

/** Spread items along y so that neighbours are at least `gap` apart, staying near where they want to be
 * and inside [lo, hi]. Classic label de-overlap: sweep down, sweep up, then centre the clusters. */
export function spread(want: number[], gap: number, lo: number, hi: number): number[] {
  const order = want.map((y, i) => ({ y, i })).sort((p, q) => p.y - q.y);
  const ys = order.map((o) => o.y);
  for (let k = 0; k < ys.length; k++) ys[k] = Math.max(ys[k], k ? ys[k - 1] + gap : lo);
  for (let k = ys.length - 1; k >= 0; k--) ys[k] = Math.min(ys[k], k < ys.length - 1 ? ys[k + 1] - gap : hi);
  for (let k = 0; k < ys.length; k++) ys[k] = Math.max(ys[k], k ? ys[k - 1] + gap : lo);
  const out = new Array<number>(want.length);
  order.forEach((o, k) => (out[o.i] = ys[k]));
  return out;
}

/**
 * Lays the graph out in a square centred on 0,0. Groups take arcs of the outer ring in proportion to
 * how many inputs they hold (each at least a small share, so a one-input group still shows); within
 * a group the inputs with the largest parts sit near the middle of the arc and the rest fan out, so
 * the labelled ones spread around the ring. Labels go outside the ring in a left and a right column
 * with leader lines, spread so none overlap.
 */
export function radialLayout(a: Attribution, size: RadialSize = RADIAL): Radial {
  const named = new Map(a.features.slice(0, size.named).map((f) => [f.feature, f]));
  const counts = new Map<GroupId, number>();
  a.all.group.forEach((g) => counts.set(g, (counts.get(g) ?? 0) + 1));
  const order = GROUP_IDS.filter((g) => counts.has(g));
  const total = a.all.feature.length || 1;
  const gap = 0.05;
  const free = Math.PI * 2 - gap * order.length;
  const minShare = 0.085;
  const raw = order.map((g) => Math.max((counts.get(g) ?? 0) / total, minShare));
  const sum = raw.reduce((s, v) => s + v, 0);
  // Start at the top, going clockwise; the first group is centred on 12 o'clock - its half span.
  let at = -Math.PI / 2 - ((raw[0] / sum) * free) / 2;
  const hubs: Hub[] = [];
  const nodes: Node[] = [];
  const maxAbs = Math.max(1e-9, ...a.all.rank.map(Math.abs));
  order.forEach((g, gi) => {
    const span = (raw[gi] / sum) * free;
    const a0 = at;
    const a1 = at + span;
    const mid = (a0 + a1) / 2;
    const part = a.groups.find((p) => p.group === g) ?? null;
    hubs.push({ group: g, label: GROUP_SHORT[g], count: counts.get(g) ?? 0, part, a0, a1, angle: mid, ...polar(size.hub, mid) });
    // Inputs of the group, largest first, placed middle-out: 0 -> middle, 1 -> left of it, 2 -> right...
    const idx = a.all.group.map((gg, i) => (gg === g ? i : -1)).filter((i) => i >= 0);
    idx.sort((p, q) => Math.abs(a.all.rank[q]) - Math.abs(a.all.rank[p]));
    const n = idx.length;
    const slots = new Array<number>(n);
    const centre = Math.floor((n - 1) / 2);
    idx.forEach((_, k) => {
      const off = Math.ceil(k / 2) * (k % 2 ? -1 : 1);
      slots[k] = Math.min(n - 1, Math.max(0, centre + off));
    });
    // Fix collisions from clamping at the ends: give each a free slot in order.
    const used = new Set<number>();
    slots.forEach((s, k) => {
      let t = s;
      while (used.has(t)) t = (t + 1) % n;
      used.add(t);
      slots[k] = t;
    });
    idx.forEach((i, k) => {
      const ang = a0 + (span * (slots[k] + 0.5)) / n;
      const f = a.all.feature[i];
      nodes.push({ i, feature: f, group: g, rank: a.all.rank[i], angle: ang, ...polar(size.ring, ang), named: named.get(f) ?? null });
    });
    at = a1 + gap;
  });

  // Labels: two columns, spread vertically, each with a leader from its node.
  const labelled = nodes.filter((n) => n.named);
  const labels: Label[] = [];
  const lim = size.ring + 46;
  for (const side of ["left", "right"] as const) {
    const mine = labelled.filter((n) => (side === "right" ? n.x >= 0 : n.x < 0));
    const ys = spread(
      mine.map((n) => polar(size.ring + 50, n.angle).y),
      size.lineHeight,
      -lim,
      lim,
    );
    mine.forEach((n, k) => {
      const x = side === "right" ? size.labelX : -size.labelX;
      const elbow = polar(size.ring + 46, n.angle);
      labels.push({ node: n, side, x, y: ys[k], elbowX: elbow.x, elbowY: elbow.y });
    });
  }

  // Outcomes on the inner ring: clean up-left, rework right, nowhere below; sized by probability.
  const angles: Record<Outcome, number> = {
    p_lands_clean: (-Math.PI * 3) / 4,
    p_lands_after_rework: -Math.PI / 12,
    p_goes_nowhere: Math.PI / 2 + 0.3,
  };
  const outcomes = OUTCOMES.map((o) => ({
    outcome: o,
    p: a.final[o],
    ...polar(size.inner + 34, angles[o]),
    r: 9 + Math.sqrt(Math.max(0, a.final[o])) * 16,
  }));
  return { nodes, hubs, labels, outcomes, maxAbs };
}

/** An edge from (x0, y0) bending through the ring toward (x1, y1): a cubic pulled toward the centre. */
export function curve(x0: number, y0: number, x1: number, y1: number, pull = 0.55): string {
  const f = (n: number) => n.toFixed(1);
  const c1x = x0 * pull;
  const c1y = y0 * pull;
  const c2x = x1 + (x0 - x1) * 0.15;
  const c2y = y1 + (y0 - y1) * 0.15;
  return `M${f(x0)},${f(y0)} C${f(c1x)},${f(c1y)} ${f(c2x)},${f(c2y)} ${f(x1)},${f(y1)}`;
}

/** An arc of radius r from angle a0 to a1 (clockwise), for the group bands and their labels. */
export function arc(r: number, a0: number, a1: number): string {
  const p0 = polar(r, a0);
  const p1 = polar(r, a1);
  const large = a1 - a0 > Math.PI ? 1 : 0;
  return `M${p0.x.toFixed(1)},${p0.y.toFixed(1)} A${r},${r} 0 ${large} 1 ${p1.x.toFixed(1)},${p1.y.toFixed(1)}`;
}

/** Edge width from a part's size: thin hairlines for the many small ones, up to `max` for the largest. */
export function width(v: number, maxAbs: number, max = 9, min = 0.5): number {
  return min + Math.sqrt(Math.abs(v) / maxAbs) * (max - min);
}

/** The same arc drawn the other way (counter-clockwise from a1 to a0), so text on the lower half reads
 * left to right. */
export function arcReversed(r: number, a0: number, a1: number): string {
  const p0 = polar(r, a1);
  const p1 = polar(r, a0);
  const large = a1 - a0 > Math.PI ? 1 : 0;
  return `M${p0.x.toFixed(1)},${p0.y.toFixed(1)} A${r},${r} 0 ${large} 0 ${p1.x.toFixed(1)},${p1.y.toFixed(1)}`;
}
