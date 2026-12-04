// The attribution payload (ADR 0035) as the PR page reads it, and the radial graph's geometry.
import { describe, expect, test } from "bun:test";
import {
  addsUp,
  arc,
  arcReversed,
  parseAttribution,
  plainSentence,
  radialLayout,
  RADIAL,
  signed,
  spread,
  wrap,
} from "../lib/attribution";
import { toExplanation } from "../lib/explanations";

const pt = (rank: number, c: number, r: number, n: number) => ({ rank, p_lands_clean: c, p_lands_after_rework: r, p_goes_nowhere: n });

/** A payload that adds up: base 0.49 -> final 0.71. */
function payload() {
  const features = [
    { feature: "LA", label: "Lines added", group: "size", value: 18, display: "18", ...pt(0.1, 0.08, 0.033, -0.113) },
    { feature: "ah_clean_rate", label: "Share of the author's earlier PRs here that landed clean", group: "author", value: 0.25, display: "25%", ...pt(-0.08, -0.07, -0.0167, 0.0867) },
    { feature: "touches_ci_config", label: "Touches CI configuration", group: "checks", value: true, display: "yes", ...pt(-0.04, -0.04, 0, 0.04) },
  ];
  return {
    base: pt(0.49, 0.33, 0.27, 0.4),
    member: pt(0.67, 0.42, 0.33, 0.25),
    final: pt(0.71, 0.58, 0.22, 0.2),
    features,
    other: { count: 158, ...pt(0.2, 0.11, 0.0437, -0.1537) },
    blend: pt(0.04, 0.17, -0.11, -0.06),
    groups: [
      { group: "size", label: "Size and spread of the change", count: 60, ...pt(0.2, 0.15, 0.0833, -0.2333) },
      { group: "author", label: "The author", count: 40, ...pt(-0.06, -0.05, -0.0167, 0.0667) },
      { group: "checks", label: "CI, scanners and dependencies", count: 61, ...pt(0.04, -0.02, 0.1, -0.08) },
    ],
    all: {
      feature: ["LA", "ah_clean_rate", "touches_ci_config", ...Array.from({ length: 158 }, (_, i) => `f${i}`)],
      group: ["size", "author", "checks", ...Array.from({ length: 158 }, (_, i) => (i < 59 ? "size" : i < 98 ? "author" : "checks"))],
      rank: [0.1, -0.08, -0.04, ...Array.from({ length: 158 }, (_, i) => (i % 2 ? 0.002 : -0.001))],
    },
    n_features: 161,
  };
}

describe("parseAttribution", () => {
  test("a payload whose parts add up is read, as an object or as jsonb text", () => {
    const a = parseAttribution(payload())!;
    expect(a.features.map((f) => f.feature)).toEqual(["LA", "ah_clean_rate", "touches_ci_config"]);
    expect(addsUp(a)).toBe(true);
    expect(parseAttribution(JSON.stringify(payload()))!.final.rank).toBe(0.71);
  });

  test("absent, malformed or not adding up is treated as absent, never drawn wrong", () => {
    expect(parseAttribution(null)).toBeNull();
    expect(parseAttribution("not json")).toBeNull();
    expect(parseAttribution({ ...payload(), base: { rank: "x" } })).toBeNull();
    expect(parseAttribution({ ...payload(), blend: pt(0.5, 0.17, -0.11, -0.06) })).toBeNull();
    const bad = payload();
    bad.all.rank = bad.all.rank.slice(1);
    expect(parseAttribution(bad)).toBeNull();
  });

  test("a payload without `all` falls back to the top features", () => {
    const p: Record<string, unknown> = payload();
    delete p.all;
    expect(parseAttribution(p)!.all.feature).toEqual(["LA", "ah_clean_rate", "touches_ci_config"]);
  });

  test("an explanation row carries it; an old row without it has none", () => {
    const base = {
      delivery_id: "d-1",
      model_version: "m/1/new_repos",
      reasons: [{ feature: "LA", value: 18, direction: "raises", weight: 0.1, text: "Lines added: 18" }],
      llm_summary: null,
      llm_checklist: null,
      llm_model: null,
      llm_at: null,
      created_at: "2026-12-03T10:00:00Z",
    };
    expect(toExplanation({ ...base, attribution: payload() })!.attribution!.n_features).toBe(161);
    expect(toExplanation(base)!.attribution).toBeNull();
  });
});

describe("radialLayout", () => {
  const a = parseAttribution(payload())!;
  const L = radialLayout(a);

  test("every input is a node on the outer ring, and only the top ones are named", () => {
    expect(L.nodes).toHaveLength(161);
    for (const n of L.nodes) expect(Math.hypot(n.x, n.y)).toBeCloseTo(RADIAL.ring, 6);
    expect(L.nodes.filter((n) => n.named).map((n) => n.feature).sort()).toEqual(["LA", "ah_clean_rate", "touches_ci_config"]);
  });

  test("groups take arcs in order, without overlapping, each node inside its group's arc", () => {
    expect(L.hubs.map((h) => h.group)).toEqual(["size", "author", "checks"]);
    for (let i = 1; i < L.hubs.length; i++) expect(L.hubs[i].a0).toBeGreaterThan(L.hubs[i - 1].a1);
    expect(L.hubs.at(-1)!.a1 - L.hubs[0].a0).toBeLessThan(Math.PI * 2);
    for (const n of L.nodes) {
      const h = L.hubs.find((x) => x.group === n.group)!;
      expect(n.angle).toBeGreaterThan(h.a0);
      expect(n.angle).toBeLessThan(h.a1);
    }
  });

  test("labels sit outside the ring on their side and never overlap", () => {
    for (const side of ["left", "right"] as const) {
      const ys = L.labels.filter((l) => l.side === side).map((l) => l.y).sort((p, q) => p - q);
      for (let i = 1; i < ys.length; i++) expect(ys[i] - ys[i - 1]).toBeGreaterThanOrEqual(RADIAL.lineHeight - 1e-9);
    }
    for (const l of L.labels) expect(Math.abs(l.x)).toBeGreaterThan(RADIAL.ring);
  });

  test("outcomes are sized by their probability", () => {
    const r = Object.fromEntries(L.outcomes.map((o) => [o.outcome, o.r]));
    expect(r.p_lands_clean).toBeGreaterThan(r.p_lands_after_rework);
  });
});

describe("helpers", () => {
  test("spread keeps order and spacing within bounds", () => {
    const ys = spread([0, 1, 2, 100], 20, -50, 120);
    expect(ys[1] - ys[0]).toBeGreaterThanOrEqual(20);
    expect(ys[2] - ys[1]).toBeGreaterThanOrEqual(20);
    expect(ys[3]).toBeGreaterThanOrEqual(ys[2] + 20);
    expect(Math.min(...ys)).toBeGreaterThanOrEqual(-50);
  });

  test("wrap breaks at a space and clips the second line", () => {
    expect(wrap("Files changed", 24)).toEqual(["Files changed", ""]);
    const [a, b] = wrap("Share of the author's earlier PRs here that landed clean", 24);
    expect(a).toBe("Share of the author's");
    expect(b.endsWith("…")).toBe(true);
    expect(b.length).toBeLessThanOrEqual(24);
  });

  test("signed and the plain sentence", () => {
    expect(signed(0.0412)).toBe("+0.041");
    expect(signed(-0.0412)).toBe("−0.041");
    expect(signed(0.00001)).toBe("±0.000");
    const s = plainSentence(parseAttribution(payload())!);
    expect(s).toBe(
      "Ranks 0.71, above the 0.49 a typical PR starts at; raised most by lines added (18, +0.100), held back most by share of the author's earlier PRs here that landed clean (25%, −0.080).",
    );
  });

  test("arcs run clockwise, reversed ones counter-clockwise between the same points", () => {
    expect(arc(10, 0, Math.PI / 2)).toBe("M10.0,0.0 A10,10 0 0 1 0.0,10.0");
    expect(arcReversed(10, 0, Math.PI / 2)).toBe("M0.0,10.0 A10,10 0 0 0 10.0,0.0");
  });
});
