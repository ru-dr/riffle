// The Settings page's Model section (ADR 0039): its defaults and bounds against the org_rules and
// org_config contracts, the documents it writes, the form's checks, and the status it reads.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { globalStatus, readModelPage, toRepoStatus } from "../lib/model-status";
import {
  CALIBRATION_METHODS,
  F,
  fmt,
  fromStored,
  mergeOrgRules,
  MODEL_BOUNDS,
  MODEL_DEFAULTS,
  nextRetrain,
  ORG_RULES_VERSION,
  parseModelForm,
  SCHEDULES,
  toDriftPatch,
  toLifecycleDoc,
  type Lifecycle,
} from "../lib/model-settings";
import { writeSettings } from "../lib/settings";
import { FakePool } from "./fake-db";

const contract = (name: string) =>
  JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "..", "contracts", `${name}.schema.json`), "utf8"));
const RULES = contract("org_rules");
const CONFIG = contract("org_config");
const LC = RULES.properties.model.properties.lifecycle;
const DRIFT = CONFIG.properties.monitoring.properties.drift;

/** Enough of JSON Schema for these blocks: type, enum, minimum, maximum, additionalProperties false. */
function check(schema: any, v: unknown, at = "$"): string[] {
  const errs: string[] = [];
  const types = schema.type ? [schema.type].flat() : null;
  const typeOf = (x: unknown) =>
    x === null ? "null" : Array.isArray(x) ? "array" : Number.isInteger(x) ? "integer" : typeof x === "object" ? "object" : typeof x;
  if (types && !types.some((t: string) => t === typeOf(v) || (t === "number" && typeOf(v) === "integer")))
    errs.push(`${at}: ${typeOf(v)} is not ${types}`);
  if (schema.enum && !schema.enum.includes(v)) errs.push(`${at}: ${v} not in ${schema.enum}`);
  if (typeof v === "number") {
    if (schema.minimum !== undefined && v < schema.minimum) errs.push(`${at}: below ${schema.minimum}`);
    if (schema.maximum !== undefined && v > schema.maximum) errs.push(`${at}: above ${schema.maximum}`);
  }
  if (v && typeof v === "object" && !Array.isArray(v)) {
    for (const [k, x] of Object.entries(v)) {
      if (!schema.properties?.[k]) {
        if (schema.additionalProperties === false) errs.push(`${at}.${k}: not in the schema`);
        continue;
      }
      errs.push(...check(schema.properties[k], x, `${at}.${k}`));
    }
  }
  return errs;
}

describe("the contracts are the source of truth", () => {
  test("org_rules model.lifecycle: version, defaults, enums and bounds", () => {
    expect(RULES["x-riffle-version"]).toBe(ORG_RULES_VERSION);
    const defaults = (s: any): unknown =>
      s.properties ? Object.fromEntries(Object.entries(s.properties).map(([k, x]) => [k, defaults(x)])) : s.default;
    expect(toLifecycleDoc(MODEL_DEFAULTS.lifecycle)).toEqual(defaults(LC) as never);
    expect(SCHEDULES).toEqual(LC.properties.retrain.properties.schedule.enum);
    expect(CALIBRATION_METHODS).toEqual(LC.properties.calibration.properties.method.enum);
    const b = (s: any): any => ({ min: s.minimum, max: s.maximum, integer: s.type === "integer" });
    const r = LC.properties;
    expect(MODEL_BOUNDS.minNewOutcomes).toEqual(b(r.retrain.properties.min_new_outcomes));
    expect(MODEL_BOUNDS.promotionMaxSkillDrop).toEqual(b(r.promotion.properties.max_skill_drop));
    expect({ ...MODEL_BOUNDS.calibrationLimit }).toEqual({ ...b(r.promotion.properties.calibration_limit), integer: false });
    expect(MODEL_BOUNDS.rollbackWindowDays).toEqual(b(r.auto_rollback.properties.window_days));
    expect(MODEL_BOUNDS.rollbackMinOutcomes).toEqual(b(r.auto_rollback.properties.min_outcomes));
    expect(MODEL_BOUNDS.rollbackMaxSkillDrop).toEqual(b(r.auto_rollback.properties.max_skill_drop));
  });

  test("org_config monitoring.drift: defaults and bounds of the keys edited", () => {
    const d = DRIFT.properties;
    expect(MODEL_DEFAULTS.drift).toEqual({ enabled: d.enabled.default, threshold: d.threshold.default, windowDays: d.window_days.default });
    expect(MODEL_BOUNDS.driftThreshold).toEqual({ min: d.threshold.minimum, max: d.threshold.maximum, integer: false });
    expect(MODEL_BOUNDS.driftWindowDays).toEqual({ min: d.window_days.minimum, max: d.window_days.maximum, integer: true });
  });

  test("the documents written validate against the schemas", () => {
    const l: Lifecycle = {
      retrain: { enabled: false, schedule: "monthly", minNewOutcomes: 0, onDrift: false },
      promotion: { maxSkillDrop: 0.2, calibrationLimit: null },
      autoRollback: { enabled: true, windowDays: 90, minOutcomes: 30, maxSkillDrop: 1 },
      calibration: "isotonic",
    };
    expect(check(RULES, mergeOrgRules(null, l))).toEqual([]);
    expect(mergeOrgRules(null, l).schema_version).toMatch(new RegExp(RULES.properties.schema_version.pattern));
    expect(check(CONFIG, toDriftPatch({ enabled: false, threshold: 2, windowDays: 90 }))).toEqual([]);
    // and the checker does catch a bad one
    expect(check(LC, { retrain: { schedule: "hourly" }, calibration: { method: "none", extra: 1 } })).toHaveLength(2);
  });
});

describe("stored documents", () => {
  test("nothing stored: the defaults", () => {
    expect(fromStored(null, null)).toEqual(MODEL_DEFAULTS);
  });

  test("a value out of bounds or of the wrong type is its default, key by key; null limit means not checked", () => {
    const s = fromStored(
      { model: { lifecycle: { retrain: { schedule: "daily", min_new_outcomes: -1 }, promotion: { calibration_limit: null }, calibration: { method: "x" } } } },
      { monitoring: { drift: { threshold: 9, window_days: 3, enabled: "yes" } } },
    );
    expect(s.lifecycle.retrain).toEqual({ ...MODEL_DEFAULTS.lifecycle.retrain, schedule: "daily" });
    expect(s.lifecycle.promotion.calibrationLimit).toBeNull();
    expect(s.lifecycle.calibration).toBe("none");
    expect(s.drift).toEqual({ enabled: true, threshold: 0.2, windowDays: 3 });
  });

  test("mergeOrgRules keeps every key it does not edit", () => {
    const stored = { schema_version: "5.4", level: "org", rules: [{ id: "r" }], model: { per_repo_layer: { a: 1 }, lifecycle: { future: 1 } } };
    const out = mergeOrgRules(stored, MODEL_DEFAULTS.lifecycle) as any;
    expect(out.level).toBe("org");
    expect(out.rules).toEqual([{ id: "r" }]);
    expect(out.model.per_repo_layer).toEqual({ a: 1 });
    expect(out.model.lifecycle.future).toBe(1);
    expect(out.model.lifecycle.retrain.schedule).toBe("weekly");
    expect(out.schema_version).toBe(ORG_RULES_VERSION);
    expect(fromStored(out, null).lifecycle).toEqual(MODEL_DEFAULTS.lifecycle);
  });
});

function form(fields: Record<string, string>) {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  return f;
}

const FULL = {
  [F.lifecycleShown]: "1",
  [F.retrainEnabled]: "on",
  [F.schedule]: "daily",
  [F.minNewOutcomes]: "50",
  [F.calibration]: "platt",
  [F.promotionMaxDrop]: "0.01",
  [F.calibrationCheck]: "on",
  [F.calibrationLimit]: "0.04",
  [F.rollbackWindowDays]: "30",
  [F.rollbackMinOutcomes]: "100",
  [F.rollbackMaxDrop]: "0.1",
  [F.driftShown]: "1",
  [F.driftThreshold]: "0.3",
  [F.driftWindowDays]: "14",
};

describe("the Model section's form is checked on the server", () => {
  test("a valid form; unchecked switches are off", () => {
    expect(parseModelForm(form(FULL))).toEqual({
      ok: true,
      value: {
        lifecycle: {
          retrain: { enabled: true, schedule: "daily", minNewOutcomes: 50, onDrift: false },
          promotion: { maxSkillDrop: 0.01, calibrationLimit: 0.04 },
          autoRollback: { enabled: false, windowDays: 30, minOutcomes: 100, maxSkillDrop: 0.1 },
          calibration: "platt",
        },
        drift: { enabled: false, threshold: 0.3, windowDays: 14 },
      },
    });
  });

  test("no calibration check: the limit is null, whatever was typed", () => {
    const { [F.calibrationCheck]: _, ...rest } = FULL;
    const r = parseModelForm(form({ ...rest, [F.calibrationLimit]: "abc" }));
    expect(r.ok && r.value.lifecycle?.promotion.calibrationLimit).toBeNull();
  });

  test("blocks that were not shown are left out (a free plan sends no lifecycle)", () => {
    expect(parseModelForm(form({}))).toEqual({ ok: true, value: {} });
    const r = parseModelForm(form({ ...FULL, [F.lifecycleShown]: "" }));
    expect(r.ok && r.value.lifecycle).toBeUndefined();
  });

  test("out of bounds, wrong kinds and unknown choices are refused", () => {
    const r = parseModelForm(
      form({
        ...FULL,
        [F.schedule]: "hourly",
        [F.calibration]: "magic",
        [F.minNewOutcomes]: "1.5",
        [F.rollbackWindowDays]: "3",
        [F.rollbackMinOutcomes]: "",
        [F.promotionMaxDrop]: "0.5",
        [F.calibrationLimit]: "-1",
        [F.rollbackMaxDrop]: "2",
        [F.driftThreshold]: "0",
        [F.driftWindowDays]: "91",
      }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok)
      expect(Object.keys(r.errors).sort()).toEqual(
        [
          "calibration",
          "calibration_limit",
          "drift_threshold",
          "drift_window_days",
          "min_new_outcomes",
          "promotion_max_drop",
          "retrain_schedule",
          "rollback_max_drop",
          "rollback_min_outcomes",
          "rollback_window_days",
        ].sort(),
      );
  });
});

describe("saving the Model section", () => {
  const base = { settings: { mode: "merge_first" as const, seniorTop: 0.05, reviewTop: 0.2, minScored: 20 }, aiReview: false, reposShown: [], reposOn: [] };
  const storedConfig = { monitoring: { drift: { enabled: true, threshold: 0.2, window_days: 7, reference_days: 60, notify: "none" } }, later: 1 };
  const storedRules = { level: "org", model: { per_repo_layer: { x: 1 } } };
  const pool = () =>
    new FakePool((t) =>
      t.includes("FROM tenants") ? [{ "?column?": 1 }] : t.includes("SELECT config, rules FROM tenant_settings") ? [{ config: storedConfig, rules: storedRules }] : [],
    );

  test("lifecycle into rules and drift into config, merged; other keys survive", async () => {
    const p = pool();
    const l = { ...MODEL_DEFAULTS.lifecycle, calibration: "isotonic" as const };
    await writeSettings("48213", { ...base, model: { lifecycle: l, drift: { enabled: false, threshold: 0.5, windowDays: 14 } } }, "octocat", p);
    const up = p.log.find((r) => r.text.includes("INSERT INTO tenant_settings"))!;
    const config = JSON.parse(up.values?.[1] as string);
    const rules = JSON.parse(up.values?.[2] as string);
    expect(config.later).toBe(1);
    expect(config.monitoring.drift).toEqual({ enabled: false, threshold: 0.5, window_days: 14, reference_days: 60, notify: "none" });
    expect(rules.level).toBe("org");
    expect(rules.model.per_repo_layer).toEqual({ x: 1 });
    expect(rules.model.lifecycle.calibration.method).toBe("isotonic");
    expect(up.text).toContain("rules = EXCLUDED.rules");
  });

  test("without the lifecycle block the stored rules are written back unchanged", async () => {
    const p = pool();
    await writeSettings("48213", { ...base, model: { drift: MODEL_DEFAULTS.drift } }, "octocat", p);
    const up = p.log.find((r) => r.text.includes("INSERT INTO tenant_settings"))!;
    expect(JSON.parse(up.values?.[2] as string)).toEqual(storedRules);
  });
});

describe("the status shown", () => {
  const row = {
    repo: "acme/web",
    model_version: "riffle-outcome-setup-g/7/new_repos",
    serving_since: "2026-11-20T10:00:00Z",
    day: "2026-12-03",
    status: "insufficient_data" as const,
    reasons: ["not enough PRs or outcomes to measure anything"],
    live_skill: null,
    validation_skill: "0.12",
    live_calibration_error: null,
    n_outcomes: "0",
    prediction_psi: null,
    last_retrain_day: null,
    last_retrain_reason: null,
  };

  test("null stays null (shown as a dash), never 0", () => {
    const s = toRepoStatus(row);
    expect(s.own_model).toBe(false);
    expect(s.health?.live_skill).toBeNull();
    expect(s.health?.validation_skill).toBe(0.12);
    expect(fmt(s.health?.live_skill)).toBe("—");
    expect(fmt(0)).toBe("0.000");
    expect(toRepoStatus({ ...row, day: null, status: null }).health).toBeNull();
  });

  test("a repo model is told apart from the global one; the global status counts only the repos it serves", () => {
    const own = toRepoStatus({ ...row, repo: "acme/api", model_version: "riffle-outcome-acme-api/3/seen_repos", status: "drift" });
    const glob = toRepoStatus({ ...row, model_version: "riffle-outcome-setup-g/8/new_repos", serving_since: "2026-12-01T00:00:00Z" });
    const older = toRepoStatus({ ...row, repo: "acme/old", status: "ok", serving_since: "2026-10-01T00:00:00Z" });
    expect(own.own_model).toBe(true);
    const g = globalStatus([own, glob, older]);
    expect(g.version).toBe("8");
    expect(g.serving_since).toBe("2026-12-01T00:00:00.000Z");
    expect(g.statuses).toEqual({ ok: 1, warn: 0, drift: 0, insufficient_data: 1 });
    expect(globalStatus([]).version).toBeNull();
  });

  test("next retrain: none on free, off, drift, schedule", () => {
    const l = MODEL_DEFAULTS.lifecycle;
    const s = { health: null, last_retrain: { day: "2026-12-01", reason: "schedule" as const } };
    expect(nextRetrain(l, s, false, "2026-12-03")).toBe("—");
    expect(nextRetrain({ ...l, retrain: { ...l.retrain, enabled: false } }, s, true, "2026-12-03")).toBe("off");
    expect(nextRetrain(l, s, true, "2026-12-03")).toBe("from 2026-12-08, after 200 new outcomes");
    expect(nextRetrain(l, s, true, "2026-12-09")).toBe("due, after 200 new outcomes");
    expect(nextRetrain(l, { health: { ...toRepoStatus(row).health!, status: "drift" }, last_retrain: null }, true, "2026-12-03")).toBe(
      "tomorrow (drift)",
    );
    expect(nextRetrain(l, { health: null, last_retrain: null }, true, "2026-12-03")).toBe("after 200 outcomes");
  });

  test("the page reads in one read-only transaction, under the tenant", async () => {
    const p = new FakePool((t) => (t.includes("SELECT rules, config") ? [{ rules: null, config: null }] : t.includes("model_health") ? [row] : []));
    const page = await readModelPage("48213", p);
    expect(page.settings).toEqual(MODEL_DEFAULTS);
    expect(page.repos).toHaveLength(1);
    expect(page.global.version).toBe("7");
    const texts = p.texts();
    expect(texts[0]).toBe("BEGIN READ ONLY");
    for (const t of texts.filter((t) => t.includes("model_health"))) expect(t).toContain("tenant_id = $1");
  });
});
