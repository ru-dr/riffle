// The Settings page's Model section (ADR 0039): how a tenant's repo models are retrained, promoted,
// calibrated and rolled back (org_rules model.lifecycle, stored in tenant_settings.rules) and how
// drift is watched (org_config monitoring.drift, stored in tenant_settings.config). Pure (no
// database, no Node APIs), so the form runs it in the browser and tests run it as is.
//
// contracts/org_rules.schema.json and contracts/org_config.schema.json are the source of truth: the
// bounds and defaults below restate them, and tests/model-settings.test.ts fails if they part. The
// jobs that read these values lay them over the same defaults (pipelines/training/lifecycle.py).

export const ORG_RULES_VERSION = "5.5";

export type Schedule = "daily" | "weekly" | "monthly";
export const SCHEDULES: Schedule[] = ["daily", "weekly", "monthly"];
export const SCHEDULE_DAYS: Record<Schedule, number> = { daily: 1, weekly: 7, monthly: 30 };
export type CalibrationMethod = "none" | "isotonic" | "platt";
export const CALIBRATION_METHODS: CalibrationMethod[] = ["none", "isotonic", "platt"];

/** org_rules model.lifecycle: decides which repo model serves, so it is hashed into model_version. */
export interface Lifecycle {
  retrain: { enabled: boolean; schedule: Schedule; minNewOutcomes: number; onDrift: boolean };
  promotion: { maxSkillDrop: number; /** null: not checked. */ calibrationLimit: number | null };
  autoRollback: { enabled: boolean; windowDays: number; minOutcomes: number; maxSkillDrop: number };
  calibration: CalibrationMethod;
}

/** org_config monitoring.drift: the keys this page edits (watching only; never changes what serves). */
export interface Drift {
  enabled: boolean;
  threshold: number;
  windowDays: number;
}

export interface ModelSettings {
  lifecycle: Lifecycle;
  drift: Drift;
}

export const MODEL_DEFAULTS: ModelSettings = {
  lifecycle: {
    retrain: { enabled: true, schedule: "weekly", minNewOutcomes: 200, onDrift: true },
    promotion: { maxSkillDrop: 0.005, calibrationLimit: 0.03 },
    autoRollback: { enabled: true, windowDays: 14, minOutcomes: 200, maxSkillDrop: 0.05 },
    calibration: "none",
  },
  drift: { enabled: true, threshold: 0.2, windowDays: 7 },
};

export const MODEL_BOUNDS = {
  minNewOutcomes: { min: 0, max: 100000, integer: true },
  promotionMaxSkillDrop: { min: 0, max: 0.2, integer: false },
  calibrationLimit: { min: 0, max: 0.5, integer: false },
  rollbackWindowDays: { min: 7, max: 90, integer: true },
  rollbackMinOutcomes: { min: 30, max: 100000, integer: true },
  rollbackMaxSkillDrop: { min: 0, max: 1, integer: false },
  driftThreshold: { min: 0.01, max: 2, integer: false },
  driftWindowDays: { min: 1, max: 90, integer: true },
} as const;

type Bound = (typeof MODEL_BOUNDS)[keyof typeof MODEL_BOUNDS];

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const obj = (v: unknown): Record<string, unknown> => (isPlainObject(v) ? v : {});
const inBound = (v: unknown, b: Bound): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= b.min && v <= b.max && (!b.integer || Number.isInteger(v)) ? v : undefined;
const bool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);
const oneOf = <T extends string>(v: unknown, all: T[]): T | undefined => (all.includes(v as T) ? (v as T) : undefined);

function mergeInto(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) out[k] = isPlainObject(v) && isPlainObject(base[k]) ? mergeInto(base[k], v) : v;
  return out;
}

/** Stored documents back to settings; anything missing or out of bounds is its default, as lifecycle.py reads it. */
export function fromStored(rules: unknown, config: unknown): ModelSettings {
  const lc = obj(obj(obj(rules).model).lifecycle);
  const r = obj(lc.retrain);
  const p = obj(lc.promotion);
  const a = obj(lc.auto_rollback);
  const d = obj(obj(obj(config).monitoring).drift);
  const D = MODEL_DEFAULTS.lifecycle;
  const B = MODEL_BOUNDS;
  return {
    lifecycle: {
      retrain: {
        enabled: bool(r.enabled) ?? D.retrain.enabled,
        schedule: oneOf(r.schedule, SCHEDULES) ?? D.retrain.schedule,
        minNewOutcomes: inBound(r.min_new_outcomes, B.minNewOutcomes) ?? D.retrain.minNewOutcomes,
        onDrift: bool(r.on_drift) ?? D.retrain.onDrift,
      },
      promotion: {
        maxSkillDrop: inBound(p.max_skill_drop, B.promotionMaxSkillDrop) ?? D.promotion.maxSkillDrop,
        calibrationLimit:
          p.calibration_limit === null ? null : (inBound(p.calibration_limit, B.calibrationLimit) ?? D.promotion.calibrationLimit),
      },
      autoRollback: {
        enabled: bool(a.enabled) ?? D.autoRollback.enabled,
        windowDays: inBound(a.window_days, B.rollbackWindowDays) ?? D.autoRollback.windowDays,
        minOutcomes: inBound(a.min_outcomes, B.rollbackMinOutcomes) ?? D.autoRollback.minOutcomes,
        maxSkillDrop: inBound(a.max_skill_drop, B.rollbackMaxSkillDrop) ?? D.autoRollback.maxSkillDrop,
      },
      calibration: oneOf(obj(lc.calibration).method, CALIBRATION_METHODS) ?? D.calibration,
    },
    drift: {
      enabled: bool(d.enabled) ?? MODEL_DEFAULTS.drift.enabled,
      threshold: inBound(d.threshold, B.driftThreshold) ?? MODEL_DEFAULTS.drift.threshold,
      windowDays: inBound(d.window_days, B.driftWindowDays) ?? MODEL_DEFAULTS.drift.windowDays,
    },
  };
}

/** org_rules model.lifecycle, as the contract spells it. */
export function toLifecycleDoc(l: Lifecycle) {
  return {
    retrain: {
      enabled: l.retrain.enabled,
      schedule: l.retrain.schedule,
      min_new_outcomes: l.retrain.minNewOutcomes,
      on_drift: l.retrain.onDrift,
    },
    promotion: { max_skill_drop: l.promotion.maxSkillDrop, calibration_limit: l.promotion.calibrationLimit },
    auto_rollback: {
      enabled: l.autoRollback.enabled,
      window_days: l.autoRollback.windowDays,
      min_outcomes: l.autoRollback.minOutcomes,
      max_skill_drop: l.autoRollback.maxSkillDrop,
    },
    calibration: { method: l.calibration },
  };
}

/**
 * The stored org_rules document (tenant_settings.rules) with model.lifecycle set: every key this page
 * edits is overwritten, every other key (model.per_repo_layer, rules, keys added later) is kept.
 */
export function mergeOrgRules(stored: unknown, l: Lifecycle): Record<string, unknown> {
  return mergeInto(obj(stored), { schema_version: ORG_RULES_VERSION, model: { lifecycle: toLifecycleDoc(l) } });
}

/** The org_config patch for monitoring.drift: only enabled, threshold and window_days; metric, reference_days, min_prs and notify stay as stored. */
export function toDriftPatch(d: Drift) {
  return { monitoring: { drift: { enabled: d.enabled, threshold: d.threshold, window_days: d.windowDays } } };
}

// ---- the form

/** What the Model section sends. lifecycle is undefined when it was not offered (a plan without repo models). */
export interface ModelInput {
  lifecycle?: Lifecycle;
  drift?: Drift;
}

export type ModelField =
  | "retrain_schedule"
  | "min_new_outcomes"
  | "calibration"
  | "promotion_max_drop"
  | "calibration_limit"
  | "rollback_window_days"
  | "rollback_min_outcomes"
  | "rollback_max_drop"
  | "drift_threshold"
  | "drift_window_days";
export type ModelErrors = Partial<Record<ModelField, string>>;

/** Form names (the browser sends percentages of skill and calibration as plain decimals, as stored). */
export const F = {
  lifecycleShown: "model_lifecycle_shown",
  retrainEnabled: "model_retrain_enabled",
  schedule: "model_retrain_schedule",
  minNewOutcomes: "model_min_new_outcomes",
  onDrift: "model_retrain_on_drift",
  calibration: "model_calibration",
  promotionMaxDrop: "model_promotion_max_drop",
  calibrationCheck: "model_calibration_check",
  calibrationLimit: "model_calibration_limit",
  rollbackEnabled: "model_rollback_enabled",
  rollbackWindowDays: "model_rollback_window_days",
  rollbackMinOutcomes: "model_rollback_min_outcomes",
  rollbackMaxDrop: "model_rollback_max_drop",
  driftShown: "drift_shown",
  driftEnabled: "drift_enabled",
  driftThreshold: "drift_threshold",
  driftWindowDays: "drift_window_days",
} as const;

function boundText(b: Bound) {
  return b.integer ? `Enter a whole number from ${b.min} to ${b.max}.` : `Enter a number from ${b.min} to ${b.max}.`;
}

/** Parse and check the Model section. A block that was not shown is left out, so its stored values stay. */
export function parseModelForm(form: Pick<FormData, "get">): { ok: true; value: ModelInput } | { ok: false; errors: ModelErrors } {
  const errors: ModelErrors = {};
  const num = (name: string, b: Bound, field: ModelField) => {
    const raw = String(form.get(name) ?? "").trim();
    const n = Number(raw);
    if (raw === "" || inBound(n, b) === undefined) {
      errors[field] = boundText(b);
      return NaN;
    }
    return n;
  };
  const on = (name: string) => form.get(name) === "on";
  const value: ModelInput = {};
  if (form.get(F.lifecycleShown) === "1") {
    const B = MODEL_BOUNDS;
    const schedule = oneOf(String(form.get(F.schedule) ?? ""), SCHEDULES);
    if (!schedule) errors.retrain_schedule = "Choose daily, weekly or monthly.";
    const calibration = oneOf(String(form.get(F.calibration) ?? ""), CALIBRATION_METHODS);
    if (!calibration) errors.calibration = "Choose a calibration method.";
    const lifecycle: Lifecycle = {
      retrain: {
        enabled: on(F.retrainEnabled),
        schedule: schedule ?? "weekly",
        minNewOutcomes: num(F.minNewOutcomes, B.minNewOutcomes, "min_new_outcomes"),
        onDrift: on(F.onDrift),
      },
      promotion: {
        maxSkillDrop: num(F.promotionMaxDrop, B.promotionMaxSkillDrop, "promotion_max_drop"),
        calibrationLimit: on(F.calibrationCheck) ? num(F.calibrationLimit, B.calibrationLimit, "calibration_limit") : null,
      },
      autoRollback: {
        enabled: on(F.rollbackEnabled),
        windowDays: num(F.rollbackWindowDays, B.rollbackWindowDays, "rollback_window_days"),
        minOutcomes: num(F.rollbackMinOutcomes, B.rollbackMinOutcomes, "rollback_min_outcomes"),
        maxSkillDrop: num(F.rollbackMaxDrop, B.rollbackMaxSkillDrop, "rollback_max_drop"),
      },
      calibration: calibration ?? "none",
    };
    value.lifecycle = lifecycle;
  }
  if (form.get(F.driftShown) === "1") {
    value.drift = {
      enabled: on(F.driftEnabled),
      threshold: num(F.driftThreshold, MODEL_BOUNDS.driftThreshold, "drift_threshold"),
      windowDays: num(F.driftWindowDays, MODEL_BOUNDS.driftWindowDays, "drift_window_days"),
    };
  }
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value };
}

export function sameModelSettings(a: ModelSettings, b: ModelSettings): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

// ---- the status shown beside the settings

export type HealthStatus = "ok" | "warn" | "drift" | "insufficient_data";

/** One repository's latest model_health row, and what serves it (the newest score_results.model_version). */
export interface RepoModelStatus {
  repo: string;
  /** The newest score's model_version, `<model>/<version>/<bundle>`; null: never scored. */
  model_version: string | null;
  /** true: the repo's own model served the newest score; false: the global model. */
  own_model: boolean;
  /** When the serving version first scored this repository. */
  serving_since: string | null;
  /** The latest health check of this repository; null: never checked. */
  health: {
    day: string;
    status: HealthStatus;
    reasons: string[];
    live_skill: number | null;
    validation_skill: number | null;
    live_calibration_error: number | null;
    n_outcomes: number;
    prediction_psi: number | null;
  } | null;
  /** The last day the health check marked this repository's own model due for a retrain, and why. */
  last_retrain: { day: string; reason: "schedule" | "drift" } | null;
}

/** When the next automatic retrain can happen, in words. Free plans and switched-off retrains have none. */
export function nextRetrain(
  l: Lifecycle,
  s: Pick<RepoModelStatus, "health" | "last_retrain">,
  repoModels: boolean,
  today: string,
): string {
  if (!repoModels) return "—";
  if (!l.retrain.enabled) return "off";
  if (s.health?.status === "drift" && l.retrain.onDrift) return "tomorrow (drift)";
  const outcomes = l.retrain.minNewOutcomes > 0 ? `, after ${l.retrain.minNewOutcomes} new outcomes` : "";
  if (!s.last_retrain) return l.retrain.minNewOutcomes > 0 ? `after ${l.retrain.minNewOutcomes} outcomes` : "tomorrow";
  const from = addDays(s.last_retrain.day, SCHEDULE_DAYS[l.retrain.schedule]);
  return from <= today ? `due${outcomes}` : `from ${from}${outcomes}`;
}

/** "2026-12-03" + 7 → "2026-12-10" (UTC days). */
export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** A number for the table, or the dash for null (never 0: null is "not measured"). */
export function fmt(v: number | null | undefined, digits = 3): string {
  return v === null || v === undefined || !Number.isFinite(v) ? "—" : v.toFixed(digits);
}

export const STATUS_TEXT: Record<HealthStatus, string> = {
  ok: "ok",
  warn: "warn",
  drift: "drift",
  insufficient_data: "not enough data",
};
