// The attribution payload (ADR 0035) as the PR page reads it, and the waterfall built from it.
import { describe, expect, test } from "bun:test";
import { addsUp, DRIVERS_NAMED, parseAttribution, plainSentence, signed, waterfall, WATERFALL_NAMED } from "../lib/attribution";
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

describe("waterfall", () => {
  const a = parseAttribution(payload())!;

  test("steps run from a typical PR to the final rank, each starting where the last ended", () => {
    const w = waterfall(a);
    expect(w.start).toBe(0.49);
    expect(w.end).toBe(0.71);
    expect(w.steps[0].from).toBe(w.start);
    for (let i = 1; i < w.steps.length; i++) expect(w.steps[i].from).toBeCloseTo(w.steps[i - 1].to, 12);
    expect(w.steps.at(-1)!.to).toBeCloseTo(w.end, 4);
    expect(w.steps.map((s) => s.key)).toEqual(["LA", "ah_clean_rate", "touches_ci_config", "other", "blend"]);
    expect(w.steps[3].label).toBe("158 other inputs");
  });

  test("only the largest are named; the rest join the other inputs", () => {
    const w = waterfall(a, 2);
    expect(w.steps.map((s) => s.key)).toEqual(["LA", "ah_clean_rate", "other", "blend"]);
    expect(w.steps[2].label).toBe("159 other inputs");
    expect(w.steps[2].rank).toBeCloseTo(0.2 - 0.04, 12);
    expect(w.steps.at(-1)!.to).toBeCloseTo(w.end, 4);
  });

  test("the drivers list and the full waterfall add up to the same total, with the same calibration row", () => {
    const sum = (n: number) => waterfall(a, n).steps.reduce((t, s) => t + s.rank, 0);
    for (const n of [1, 2, DRIVERS_NAMED]) expect(sum(n)).toBeCloseTo(sum(WATERFALL_NAMED), 12);
    expect(sum(DRIVERS_NAMED)).toBeCloseTo(a.final.rank - a.base.rank, 4);
    const drivers = waterfall(a, DRIVERS_NAMED).steps;
    const full = waterfall(a, WATERFALL_NAMED).steps;
    expect(drivers.at(-1)).toEqual(full.at(-1)!);
    expect(drivers.at(-1)!.label).toBe("Other members and calibration");
    // With every input named in both, the "other inputs" rows match too.
    expect(drivers.at(-2)!.rank).toBeCloseTo(full.at(-2)!.rank, 12);
    expect(drivers.at(-2)!.label).toBe(full.at(-2)!.label);
  });
});

describe("helpers", () => {
  test("signed and the plain sentence", () => {
    expect(signed(0.0412)).toBe("+0.041");
    expect(signed(-0.0412)).toBe("−0.041");
    expect(signed(0.00001)).toBe("±0.000");
    const s = plainSentence(parseAttribution(payload())!);
    expect(s).toBe(
      "Ranks 0.71, above the 0.49 a typical PR starts at; raised most by lines added (18, +0.100), held back most by share of the author's earlier PRs here that landed clean (25%, −0.080).",
    );
  });
});
