"use client";
// The Settings page's model lifecycle (Pro) and drift settings. Per-repo model status is on the Repositories page.
import {
  CALIBRATION_METHODS,
  F,
  MODEL_BOUNDS,
  MODEL_DEFAULTS,
  parseModelForm,
  SCHEDULES,
  type CalibrationMethod,
  type ModelErrors,
  type ModelSettings,
  type Schedule,
} from "@/lib/model-settings";
import { TAG } from "@/components/ui";
import { NumberBox, RadioCard, Row, Section, Switch } from "./settings-form";

/** The section's values as typed (numbers as strings), like the rest of the form. */
export interface ModelValues {
  retrainEnabled: boolean;
  schedule: Schedule;
  minNewOutcomes: string;
  onDrift: boolean;
  calibration: CalibrationMethod;
  promotionMaxDrop: string;
  calibrationCheck: boolean;
  calibrationLimit: string;
  rollbackEnabled: boolean;
  rollbackWindowDays: string;
  rollbackMinOutcomes: string;
  rollbackMaxDrop: string;
  driftEnabled: boolean;
  driftThreshold: string;
  driftWindowDays: string;
}

export function toModelValues(s: ModelSettings): ModelValues {
  const l = s.lifecycle;
  return {
    retrainEnabled: l.retrain.enabled,
    schedule: l.retrain.schedule,
    minNewOutcomes: String(l.retrain.minNewOutcomes),
    onDrift: l.retrain.onDrift,
    calibration: l.calibration,
    promotionMaxDrop: String(l.promotion.maxSkillDrop),
    calibrationCheck: l.promotion.calibrationLimit !== null,
    calibrationLimit: String(l.promotion.calibrationLimit ?? MODEL_DEFAULTS.lifecycle.promotion.calibrationLimit),
    rollbackEnabled: l.autoRollback.enabled,
    rollbackWindowDays: String(l.autoRollback.windowDays),
    rollbackMinOutcomes: String(l.autoRollback.minOutcomes),
    rollbackMaxDrop: String(l.autoRollback.maxSkillDrop),
    driftEnabled: s.drift.enabled,
    driftThreshold: String(s.drift.threshold),
    driftWindowDays: String(s.drift.windowDays),
  };
}

export const sameModelValues = (a: ModelValues, b: ModelValues) => JSON.stringify(a) === JSON.stringify(b);

/** The server's checks (parseModelForm), run on the values as the form would post them. */
export function parseModelValues(v: ModelValues, repoModels: boolean): ReturnType<typeof parseModelForm> {
  const fields: Record<string, string> = {
    [F.driftShown]: "1",
    [F.driftThreshold]: v.driftThreshold,
    [F.driftWindowDays]: v.driftWindowDays,
  };
  if (repoModels)
    Object.assign(fields, {
      [F.lifecycleShown]: "1",
      [F.schedule]: v.schedule,
      [F.minNewOutcomes]: v.minNewOutcomes,
      [F.calibration]: v.calibration,
      [F.promotionMaxDrop]: v.promotionMaxDrop,
      [F.calibrationLimit]: v.calibrationLimit,
      [F.rollbackWindowDays]: v.rollbackWindowDays,
      [F.rollbackMinOutcomes]: v.rollbackMinOutcomes,
      [F.rollbackMaxDrop]: v.rollbackMaxDrop,
      ...(v.calibrationCheck ? { [F.calibrationCheck]: "on" } : {}),
    });
  return parseModelForm({ get: (k: string) => fields[k] ?? null });
}

const SCHEDULE_TEXT: Record<Schedule, string> = {
  daily: "At most once a day.",
  weekly: "At most once a week. Riffle's default.",
  monthly: "At most once every 30 days.",
};
const CALIBRATION_TEXT: Record<CalibrationMethod, { title: string; line: string }> = {
  none: { title: "None", line: "The model's own calibration. Riffle's default." },
  isotonic: { title: "Isotonic", line: "A fitted step map per outcome; needs many outcomes." },
  platt: { title: "Platt", line: "A fitted curve per outcome; steadier on small repos." },
};

export function ModelSettingsSections({
  v,
  set,
  errors,
  repoModels,
}: {
  v: ModelValues;
  set: <K extends keyof ModelValues>(k: K, val: ModelValues[K]) => void;
  errors: ModelErrors;
  repoModels: boolean;
}) {
  const B = MODEL_BOUNDS;
  const D = MODEL_DEFAULTS;
  return (
    <>
      {/* org_rules model.lifecycle: posted only when the plan has repo models. */}
      <fieldset disabled={!repoModels} className="min-w-0 space-y-10">
        <legend className="sr-only">Repo models</legend>
        {repoModels && <input type="hidden" name={F.lifecycleShown} value="1" />}
        <Section
          id="retraining"
          title="Retraining"
          description="When each repo's own model is trained again. A new version still has to pass promotion before it serves."
          aside={!repoModels ? <ProTag /> : undefined}
        >
          <Row label="Retrain automatically" htmlFor={F.retrainEnabled} help="Off: repo models are retrained only when someone starts a run.">
            <Switch id={F.retrainEnabled} name={F.retrainEnabled} checked={v.retrainEnabled} onChange={(x) => set("retrainEnabled", x)} describedBy={`${F.retrainEnabled}-hint`} />
          </Row>
          <div className="px-4 py-4 sm:px-5">
            <p id="schedule-label" className="text-[13.5px] font-medium">
              Schedule
            </p>
            <p className="mt-0.5 text-[12.5px] text-grey">Shortest time between two automatic trainings of one repo&apos;s model.</p>
            <div role="radiogroup" aria-labelledby="schedule-label" className="mt-3 grid gap-2 sm:grid-cols-3">
              {SCHEDULES.map((s) => (
                <RadioCard key={s} name={F.schedule} value={s} checked={v.schedule === s} onChange={() => set("schedule", s)} title={s[0].toUpperCase() + s.slice(1)} line={SCHEDULE_TEXT[s]} />
              ))}
            </div>
            {errors.retrain_schedule && <p className="mt-2 text-[12.5px] text-alert">{errors.retrain_schedule}</p>}
          </div>
          <Row
            label="New outcomes needed"
            htmlFor={F.minNewOutcomes}
            help={`Closed PRs with a known outcome since the last training before a scheduled retrain. Default ${D.lifecycle.retrain.minNewOutcomes}.`}
            error={errors.min_new_outcomes}
          >
            <NumberBox id={F.minNewOutcomes} value={v.minNewOutcomes} onChange={(x) => set("minNewOutcomes", x)} min={B.minNewOutcomes.min} max={B.minNewOutcomes.max} step={50} unit="PRs" error={errors.min_new_outcomes} wide />
          </Row>
          <Row label="Retrain on drift" htmlFor={F.onDrift} help="A repo whose status is drift is retrained the next morning, without waiting for the schedule.">
            <Switch id={F.onDrift} name={F.onDrift} checked={v.onDrift} onChange={(x) => set("onDrift", x)} describedBy={`${F.onDrift}-hint`} />
          </Row>
          <div className="px-4 py-4 sm:px-5">
            <p id="calibration-label" className="text-[13.5px] font-medium">
              Calibration
            </p>
            <p className="mt-0.5 text-[12.5px] text-grey">An extra step fitted at training time, saved with the model version.</p>
            <div role="radiogroup" aria-labelledby="calibration-label" className="mt-3 grid gap-2 sm:grid-cols-3">
              {CALIBRATION_METHODS.map((m) => (
                <RadioCard key={m} name={F.calibration} value={m} checked={v.calibration === m} onChange={() => set("calibration", m)} title={CALIBRATION_TEXT[m].title} line={CALIBRATION_TEXT[m].line} />
              ))}
            </div>
            {errors.calibration && <p className="mt-2 text-[12.5px] text-alert">{errors.calibration}</p>}
          </div>
        </Section>

        <Section
          id="promotion"
          title="Promotion and rollback"
          description="What a new version of a repo model must meet to serve, and when a serving version goes back to the previous one."
          aside={!repoModels ? <ProTag /> : undefined}
        >
          <Row
            label="Largest skill drop to promote"
            htmlFor={F.promotionMaxDrop}
            help={`How far a new version's validation skill may fall below the one it replaces. Default ${D.lifecycle.promotion.maxSkillDrop}.`}
            error={errors.promotion_max_drop}
          >
            <NumberBox id={F.promotionMaxDrop} value={v.promotionMaxDrop} onChange={(x) => set("promotionMaxDrop", x)} min={B.promotionMaxSkillDrop.min} max={B.promotionMaxSkillDrop.max} step={0.001} decimals={3} unit="skill" error={errors.promotion_max_drop} decimal wide />
          </Row>
          <Row label="Check calibration before promoting" htmlFor={F.calibrationCheck} help="Off: a new version is not held back by its calibration error.">
            <Switch id={F.calibrationCheck} name={F.calibrationCheck} checked={v.calibrationCheck} onChange={(x) => set("calibrationCheck", x)} describedBy={`${F.calibrationCheck}-hint`} />
          </Row>
          {v.calibrationCheck && (
            <Row
              label="Highest calibration error"
              htmlFor={F.calibrationLimit}
              help={`Validation calibration error a new version may have. Default ${D.lifecycle.promotion.calibrationLimit}.`}
              error={errors.calibration_limit}
            >
              <NumberBox id={F.calibrationLimit} value={v.calibrationLimit} onChange={(x) => set("calibrationLimit", x)} min={B.calibrationLimit.min} max={B.calibrationLimit.max} step={0.005} decimals={3} unit="error" error={errors.calibration_limit} decimal wide />
            </Row>
          )}
          <Row label="Roll back automatically" htmlFor={F.rollbackEnabled} help="Off: live numbers are only shown; rolling back stays manual.">
            <Switch id={F.rollbackEnabled} name={F.rollbackEnabled} checked={v.rollbackEnabled} onChange={(x) => set("rollbackEnabled", x)} describedBy={`${F.rollbackEnabled}-hint`} />
          </Row>
          <Row
            label="Largest live skill drop"
            htmlFor={F.rollbackMaxDrop}
            help={`Rolled back when live skill is this far below validation skill. Default ${D.lifecycle.autoRollback.maxSkillDrop}.`}
            error={errors.rollback_max_drop}
          >
            <NumberBox id={F.rollbackMaxDrop} value={v.rollbackMaxDrop} onChange={(x) => set("rollbackMaxDrop", x)} min={B.rollbackMaxSkillDrop.min} max={B.rollbackMaxSkillDrop.max} step={0.01} decimals={3} unit="skill" error={errors.rollback_max_drop} decimal wide />
          </Row>
          <Row
            label="Outcomes needed"
            htmlFor={F.rollbackMinOutcomes}
            help={`Fewer known outcomes is not enough data: never a pass or a fail. Default ${D.lifecycle.autoRollback.minOutcomes}.`}
            error={errors.rollback_min_outcomes}
          >
            <NumberBox id={F.rollbackMinOutcomes} value={v.rollbackMinOutcomes} onChange={(x) => set("rollbackMinOutcomes", x)} min={B.rollbackMinOutcomes.min} max={B.rollbackMinOutcomes.max} step={10} unit="PRs" error={errors.rollback_min_outcomes} wide />
          </Row>
          <Row
            label="Window"
            htmlFor={F.rollbackWindowDays}
            help={`Days of first scores compared with their outcomes. Default ${D.lifecycle.autoRollback.windowDays}.`}
            error={errors.rollback_window_days}
          >
            <NumberBox id={F.rollbackWindowDays} value={v.rollbackWindowDays} onChange={(x) => set("rollbackWindowDays", x)} min={B.rollbackWindowDays.min} max={B.rollbackWindowDays.max} step={1} unit="days" error={errors.rollback_window_days} />
          </Row>
        </Section>
      </fieldset>

      {/* org_config monitoring.drift: every plan. */}
      <Section id="drift" title="Drift monitoring" description="Daily: the last days of PRs against the 90 days before them. Watching only; it never changes the ranking.">
        <input type="hidden" name={F.driftShown} value="1" />
        <Row label="Watch for drift" htmlFor={F.driftEnabled} help="Off: no drift numbers. Live skill and calibration are still measured.">
          <Switch id={F.driftEnabled} name={F.driftEnabled} checked={v.driftEnabled} onChange={(x) => set("driftEnabled", x)} describedBy={`${F.driftEnabled}-hint`} />
        </Row>
        <Row
          label="Threshold (PSI)"
          htmlFor={F.driftThreshold}
          help={`At or above it a repo is drift; half of it is warn. Default ${D.drift.threshold}.`}
          error={errors.drift_threshold}
        >
          <ThresholdField value={v.driftThreshold} onChange={(x) => set("driftThreshold", x)} error={errors.drift_threshold} />
        </Row>
        <Row label="Window" htmlFor={F.driftWindowDays} help={`Days of recent PRs compared. Default ${D.drift.windowDays}.`} error={errors.drift_window_days}>
          <NumberBox id={F.driftWindowDays} value={v.driftWindowDays} onChange={(x) => set("driftWindowDays", x)} min={B.driftWindowDays.min} max={B.driftWindowDays.max} step={1} unit="days" error={errors.drift_window_days} />
        </Row>
      </Section>
    </>
  );
}

/** The PSI threshold: a slider for the glance (hidden from assistive tech) and the number input that is the value. */
function ThresholdField({ value, onChange, error }: { value: string; onChange: (v: string) => void; error?: string }) {
  const max = 1;
  const n = Number(value);
  const clamped = Number.isFinite(n) ? Math.min(max, Math.max(0, n)) : 0;
  const B = MODEL_BOUNDS.driftThreshold;
  return (
    <div className="flex items-center gap-4">
      <input
        type="range"
        min={0.05}
        max={max}
        step={0.05}
        value={clamped}
        onChange={(e) => onChange(e.target.value)}
        aria-hidden
        tabIndex={-1}
        className="rf-range w-full min-w-0 sm:w-52"
        style={{ "--p": `${((clamped - 0.05) / (max - 0.05)) * 100}%` } as React.CSSProperties}
      />
      <NumberBox id={F.driftThreshold} value={value} onChange={onChange} min={B.min} max={B.max} step={0.05} unit="PSI" error={error} decimal />
    </div>
  );
}

function ProTag() {
  return (
    <span className={`${TAG} bg-[#758BFD]/20 text-[#3f4fcf] dark:text-[#AEB8FE]`} title="Per-repo models come with the Pro plan; Free ranks every repo with the global model.">
      Pro
    </span>
  );
}
