"use client";
// The Settings page's Model section (ADR 0039). Read-only status: which model serves each repository,
// its live numbers from the daily health check (model_health, ADR 0037), and when it retrains next.
// Editable, inside the page's one form: org_rules model.lifecycle (Pro: repo models only) and
// org_config monitoring.drift (every plan). The form names are lib/model-settings.ts F; the server
// checks them again with parseModelForm.
import {
  CALIBRATION_METHODS,
  F,
  fmt,
  MODEL_BOUNDS,
  MODEL_DEFAULTS,
  nextRetrain,
  parseModelForm,
  retrainCell,
  SCHEDULES,
  STATUS_TEXT,
  type CalibrationMethod,
  type HealthStatus,
  type ModelErrors,
  type ModelSettings,
  type RepoModelStatus,
  type RetrainInfo,
  type Schedule,
} from "@/lib/model-settings";
import type { GlobalModelStatus } from "@/lib/model-status";
import type { RetrainState } from "@/app/i/[installation]/settings/retrain-action";
import { TAG } from "@/components/ui";
import { useState, useTransition } from "react";
import { Dot, NumberBox, RadioCard, Row, Section, Switch } from "./settings-form";

/** "Retrain now" (ADR 0043): the latest requests, and the Server Action bound to the installation. */
export interface RetrainControls extends RetrainInfo {
  action: (repo: string) => Promise<RetrainState>;
}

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

/** Status tags, tinted like the bands (components/ui.tsx TAG). */
const STATUS_TAG: Record<HealthStatus, string> = {
  ok: "bg-accent/15 text-accent",
  warn: "bg-warn/15 text-warn",
  drift: "bg-alert/15 text-alert",
  insufficient_data: "bg-wash font-normal text-grey",
};

function StatusTag({ status, n, title }: { status: HealthStatus; n?: number; title?: string }) {
  return (
    <span className={`${TAG} ${STATUS_TAG[status]}`} title={title}>
      {n !== undefined && <span className="mr-1">{n}</span>}
      {STATUS_TEXT[status]}
    </span>
  );
}

export function ModelStatus({
  global,
  repos,
  saved,
  repoModels,
  today,
  retrain = null,
  canRetrain = false,
}: {
  global: GlobalModelStatus;
  repos: RepoModelStatus[];
  /** The saved settings: the next retrain follows what is in force, not what is being typed. */
  saved: ModelSettings;
  repoModels: boolean;
  today: string;
  /** null: the requests could not be read, so there is no button. */
  retrain?: RetrainControls | null;
  /** The signed-in user administers the account (the same check as saving). */
  canRetrain?: boolean;
}) {
  const columns = retrain ? 8 : 7;
  const counted = (Object.keys(global.statuses) as HealthStatus[]).filter((k) => global.statuses[k] > 0);
  return (
    <Section
      id="model"
      title="Model"
      description="Which model ranks each repo and how it is doing. Measured daily from outcomes Riffle has seen."
      aside={!repoModels ? <ProTag /> : undefined}
    >
      <div className="px-4 py-3.5 sm:px-5">
        <p className="text-[13.5px] font-medium">Global model</p>
        <p className="tabular mt-1 flex flex-wrap items-center gap-x-1 text-[12.5px] leading-5 text-nickel">
          <span className="font-mono text-[12px] text-ink">{global.name}</span>
          <Dot />
          {global.version ? <>version {global.version} @champion</> : <span className="text-grey">not serving any of your repos yet</span>}
          {global.serving_since && (
            <>
              <Dot />
              serving since {global.serving_since.slice(0, 10)}
            </>
          )}
        </p>
        <p className="mt-1 flex flex-wrap items-center gap-x-1 text-[12.5px] leading-5 text-nickel">
          <span className="text-grey">Health on your repos:</span>
          {counted.length === 0 ? (
            <span className="text-grey">not checked yet</span>
          ) : (
            counted.map((k) => <StatusTag key={k} status={k} n={global.statuses[k]} />)
          )}
          {global.checked && <span className="text-grey">(checked {global.checked})</span>}
        </p>
        <p className="mt-1 text-[12.5px] text-grey">Retrained weekly by Riffle; the global model is shared.</p>
      </div>

      <div className="overflow-x-auto">
        <table className={`tabular w-full text-left text-[12.5px] ${retrain ? "min-w-[54rem]" : "min-w-[46rem]"}`}>
          <thead className="text-[11.5px] text-grey">
            <tr className="border-b">
              <th scope="col" className="px-4 py-2 font-medium sm:pl-5">Repo</th>
              <th scope="col" className="px-2 py-2 font-medium">Model</th>
              <th scope="col" className="px-2 py-2 font-medium" title="The last day the health check sent this repo's own model to be retrained">Last retrain</th>
              <th scope="col" className="px-2 py-2 text-right font-medium" title="Skill on scored PRs whose outcome is known, against the version's validation skill">Live / validation skill</th>
              <th scope="col" className="px-2 py-2 text-right font-medium" title="Live calibration error, 15 equal-size groups">Calibration error</th>
              <th scope="col" className="px-2 py-2 font-medium">Drift</th>
              <th scope="col" className={`py-2 font-medium ${retrain ? "px-2" : "px-4 sm:pr-5"}`}>Next retrain</th>
              {retrain && (
                <th scope="col" className="px-4 py-2 font-medium sm:pr-5" title="Train this repo's own model now; promotion still decides whether the new version serves">
                  Retrain now
                </th>
              )}
            </tr>
          </thead>
          <tbody className="divide-y">
            {repos.length === 0 && (
              <tr>
                <td colSpan={columns} className="px-4 py-3 text-grey sm:px-5">
                  No repo has been scored yet.
                </td>
              </tr>
            )}
            {repos.map((r) => {
              const h = r.health;
              const [, version] = (r.model_version ?? "").split("/");
              return (
                <tr key={r.repo} className="align-top">
                  <td className="px-4 py-2 font-medium text-ink sm:pl-5">{r.repo}</td>
                  <td className="px-2 py-2 text-nickel">
                    {!r.model_version ? (
                      <span className="text-grey">—</span>
                    ) : r.own_model ? (
                      <>own · v{version}</>
                    ) : (
                      <>
                        global · v{version}
                        {!repoModels && <span className="ml-1.5 text-[11px] text-grey">own model: Pro</span>}
                      </>
                    )}
                  </td>
                  <td className="px-2 py-2 text-nickel">
                    {r.last_retrain ? (
                      <>
                        {r.last_retrain.day} <span className="text-grey">({r.last_retrain.reason})</span>
                      </>
                    ) : (
                      <span className="text-grey">—</span>
                    )}
                  </td>
                  <td className="px-2 py-2 text-right text-nickel">
                    {h && h.live_skill !== null ? (
                      <>
                        <span className="text-ink">{fmt(h.live_skill)}</span> / {fmt(h.validation_skill)}
                        <span className="block text-[11px] text-grey">{h.n_outcomes} outcomes</span>
                      </>
                    ) : (
                      <span className="text-grey" title={h ? `${h.n_outcomes} outcomes known` : "not checked yet"}>
                        not enough data{h && h.validation_skill !== null ? ` / ${fmt(h.validation_skill)}` : ""}
                      </span>
                    )}
                  </td>
                  <td className="px-2 py-2 text-right text-nickel">{h ? fmt(h.live_calibration_error) : "—"}</td>
                  <td className="px-2 py-2">
                    {h ? (
                      <StatusTag status={h.status} title={h.reasons.join("; ") || undefined} />
                    ) : (
                      <span className="text-grey">not checked yet</span>
                    )}
                  </td>
                  <td className={`py-2 text-nickel ${retrain ? "px-2" : "px-4 sm:pr-5"}`}>{nextRetrain(saved.lifecycle, r, repoModels, today)}</td>
                  {retrain && (
                    <td className="px-4 py-2 sm:pr-5">
                      <RetrainButton repo={r.repo} controls={retrain} admin={canRetrain} repoModels={repoModels} />
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Section>
  );
}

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

const RETRAIN_TONE = {
  progress: "bg-accent/15 text-accent",
  done: "bg-grey/15 text-nickel",
  alert: "bg-alert/15 text-alert",
  quiet: "",
} as const;

/**
 * One repo's "Retrain now": the newest request's state as a tag, and a button that calls the retrainNow
 * Server Action (it checks the session, the admin and the plan again). type="button": it sits inside the
 * settings form and must never submit it.
 */
function RetrainButton({ repo, controls, admin, repoModels }: { repo: string; controls: RetrainControls; admin: boolean; repoModels: boolean }) {
  const [pending, start] = useTransition();
  const [answer, setAnswer] = useState<RetrainState | null>(null);
  const cell = retrainCell(controls.latest[repo], controls, { admin, repoModels });
  return (
    <div className="flex flex-col items-start gap-1">
      <div className="flex flex-wrap items-center gap-1.5">
        {cell.text && (
          <span className={`${TAG} ${RETRAIN_TONE[cell.tone]}`} title={cell.detail}>
            {cell.text}
          </span>
        )}
        <button
          type="button"
          disabled={!cell.can || pending}
          aria-busy={pending}
          title={cell.why ?? "Train this repo's own model now. Promotion decides the next morning whether it serves."}
          onClick={() =>
            start(async () => {
              try {
                setAnswer(await controls.action(repo));
              } catch {
                setAnswer({ ok: false, message: "Riffle could not take the request right now; try again in a minute." });
              }
            })
          }
          className="whitespace-nowrap rounded-md border px-2 py-0.5 text-[12px] text-nickel hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
        >
          {pending ? "Requesting…" : "Retrain"}
        </button>
      </div>
      {answer && (
        <span role="status" aria-live="polite" className={`max-w-56 text-[11.5px] leading-4 ${answer.ok ? "text-grey" : "text-alert"}`}>
          {answer.message}
        </span>
      )}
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
