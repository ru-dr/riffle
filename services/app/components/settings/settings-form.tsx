"use client";
// The Settings page's form (ADR 0036). One <form> posting to the saveSettings Server Action, so it
// also submits before hydration; the controls are controlled only to drive the live preview, the
// unsaved-changes bar and "Restore defaults". Every value is checked again on the server.
//
// Layout: a left in-page nav (tabs on small screens) and four sections, each a card of rows: a
// label, one help line, the control on the right. The save bar shows only while there are changes.
// The Model sections (ADR 0039) are in ./model-section.tsx, built from the pieces exported below.
import { useActionState, useEffect, useMemo, useRef, useState } from "react";
import type { SaveState } from "@/app/i/[installation]/settings/actions";
import { MODEL_DEFAULTS, type ModelErrors, type ModelSettings, type RepoModelStatus } from "@/lib/model-settings";
import type { GlobalModelStatus } from "@/lib/model-status";
import {
  ModelSettingsSections,
  ModelStatus,
  type RetrainControls,
  parseModelValues,
  sameModelValues,
  toModelValues,
  type ModelValues,
} from "./model-section";
import {
  asPct,
  BOUNDS,
  DEFAULTS,
  MODE_TEXT,
  preview,
  RANKING_MODES,
  rankedByPlan,
  RECENT_DAYS,
  sameSettings,
  type FieldErrors,
  type PreviewPr,
  type PreviewRepo,
  type RankingMode,
  type RankingSettings,
} from "@/lib/settings-model";

export interface PlanInfo {
  label: string;
  maxRepos: number | null;
  /** plan_entitlements.repo_model: repositories may have their own model (Pro). */
  repoModels: boolean;
}

/** The Model section's data (lib/model-status.ts); null when it could not be read, and then it is not shown. */
export interface ModelInfo {
  settings: ModelSettings;
  global: GlobalModelStatus;
  repos: RepoModelStatus[];
  /** Today as YYYY-MM-DD (UTC), from the server. */
  today: string;
  /** "Retrain now" (ADR 0043): the latest requests and the action; null when they could not be read (no button). */
  retrain: RetrainControls | null;
}

interface Props {
  action: (prev: SaveState, form: FormData) => Promise<SaveState>;
  canEdit: boolean;
  initial: { settings: RankingSettings; aiReview: boolean };
  /** The mode saved now: switching away from it restarts the bands. */
  savedMode: RankingMode;
  repos: PreviewRepo[];
  prs: PreviewPr[];
  plan: PlanInfo;
  /** "Saved by @octocat 3 h ago" or "Riffle's defaults are in force", rendered on the server. */
  savedLabel: string;
  /** Shown above the sections when the user cannot save, rendered on the server. */
  readOnlyNote?: React.ReactNode;
  /** The installation's settings page on GitHub (repository access, uninstalling). */
  githubUrl: string;
  model: ModelInfo | null;
}

interface Values {
  mode: RankingMode;
  senior: string; // percent, as typed
  review: string;
  minScored: string;
  aiReview: boolean;
  on: Set<number>;
  /** null: the Model section is not shown, and nothing of it is posted. */
  model: ModelValues | null;
}

const toValues = (s: RankingSettings, aiReview: boolean, on: Set<number>, model: ModelSettings | null): Values => ({
  mode: s.mode,
  senior: asPct(s.seniorTop),
  review: asPct(s.reviewTop),
  minScored: String(s.minScored),
  aiReview,
  on: new Set(on),
  model: model ? toModelValues(model) : null,
});

/** The values as settings when they are valid, else null (the preview then keeps its last answer). */
function settingsOf(v: Values): RankingSettings | null {
  const senior = Number(v.senior);
  const review = Number(v.review);
  const min = Number(v.minScored);
  if (![senior, review].every((n) => v.senior !== "" && v.review !== "" && Number.isFinite(n) && n >= 0 && n <= 100)) return null;
  if (senior > review) return null;
  if (!Number.isInteger(min) || min < BOUNDS.minScored.min || min > BOUNDS.minScored.max) return null;
  return { mode: v.mode, seniorTop: Math.round(senior * 100) / 10000, reviewTop: Math.round(review * 100) / 10000, minScored: min };
}

function sameValues(a: Values, b: Values): boolean {
  if (a.mode !== b.mode || a.senior !== b.senior || a.review !== b.review || a.minScored !== b.minScored || a.aiReview !== b.aiReview)
    return false;
  if (a.on.size !== b.on.size) return false;
  for (const id of a.on) if (!b.on.has(id)) return false;
  if (a.model && b.model) return sameModelValues(a.model, b.model);
  return a.model === b.model;
}

/** Client-side checks, the same as the server's (parseForm, parseModelForm), shown as you type. */
function localErrors(v: Values, repoModels: boolean): FieldErrors & ModelErrors {
  const model = v.model ? parseModelValues(v.model, repoModels) : null;
  const e: FieldErrors & ModelErrors = model && !model.ok ? { ...model.errors } : {};
  const pct = (raw: string) => raw.trim() !== "" && Number.isFinite(Number(raw)) && Number(raw) >= 0 && Number(raw) <= 100;
  if (!pct(v.senior)) e.senior_top = "Enter a share from 0 to 100%.";
  if (!pct(v.review)) e.review_top = "Enter a share from 0 to 100%.";
  if (!e.senior_top && !e.review_top && Number(v.senior) > Number(v.review))
    e.senior_top = "Senior review cannot cover more PRs than review first, which includes it.";
  const m = Number(v.minScored);
  if (v.minScored.trim() === "" || !Number.isInteger(m) || m < BOUNDS.minScored.min || m > BOUNDS.minScored.max)
    e.min_scored = `Enter a whole number from ${BOUNDS.minScored.min} to ${BOUNDS.minScored.max}.`;
  return e;
}

const INITIAL_STATE: SaveState = { status: "idle", message: "", at: 0 };

/** One line per mode: what comes first. The formulas stay behind "How it's computed". */
const MODE_LINE: Record<RankingMode, { tag: string; line: string }> = {
  merge_first: { tag: "Default", line: "PRs most likely to merge cleanly come first." },
  risk_first: { tag: "Experimental", line: "PRs likely to merge and then break something come first." },
};

const SECTIONS = [
  { id: "general", title: "General" },
  { id: "bands", title: "Bands" },
  { id: "repositories", title: "Repositories" },
  { id: "ai-review", title: "AI review" },
  { id: "model", title: "Model" },
  { id: "retraining", title: "Retraining" },
  { id: "promotion", title: "Promotion" },
  { id: "drift", title: "Drift" },
] as const;
/** Without the Model data only its notice is shown. */
const SECTIONS_WITHOUT_MODEL = SECTIONS.filter((s) => !["retraining", "promotion", "drift"].includes(s.id));
const IDS = SECTIONS.map((s) => s.id);
const IDS_WITHOUT_MODEL = SECTIONS_WITHOUT_MODEL.map((s) => s.id);

export function SettingsForm(p: Props) {
  const initialOn = useMemo(() => new Set(p.repos.filter((r) => r.enabled).map((r) => r.repo_id)), [p.repos]);
  const [baseline, setBaseline] = useState<Values>(() =>
    toValues(p.initial.settings, p.initial.aiReview, initialOn, p.model?.settings ?? null),
  );
  const [v, setV] = useState<Values>(baseline);
  const [state, formAction, pending] = useActionState(p.action, INITIAL_STATE);
  const [toast, setToast] = useState<SaveState | null>(null);
  const [savedLabel, setSavedLabel] = useState(p.savedLabel);
  const [savedMode, setSavedMode] = useState(p.savedMode);
  const [savedModel, setSavedModel] = useState<ModelSettings | null>(p.model?.settings ?? null);
  const lastAt = useRef(0);
  const sections = p.model ? SECTIONS : SECTIONS_WITHOUT_MODEL;

  useEffect(() => {
    if (!state.at || state.at === lastAt.current) return;
    lastAt.current = state.at;
    setToast(state);
    if (state.status === "saved") {
      setBaseline(v);
      setSavedLabel("Saved just now");
      setSavedMode(v.mode);
      if (v.model && savedModel) {
        const m = parseModelValues(v.model, p.plan.repoModels);
        if (m.ok) setSavedModel({ lifecycle: m.value.lifecycle ?? savedModel.lifecycle, drift: m.value.drift ?? savedModel.drift });
      }
    }
    // Only a new answer from the server moves the baseline; v is read as it was when it came.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), toast.status === "error" ? 9000 : 5000);
    return () => clearTimeout(t);
  }, [toast]);

  const dirty = !sameValues(v, baseline);
  const local = localErrors(v, p.plan.repoModels);
  const errors: FieldErrors & ModelErrors = { ...(state.status === "error" && !dirty ? state.errors : {}), ...local };
  const valid = Object.keys(local).length === 0;

  // Warn before leaving with unsaved changes.
  useEffect(() => {
    if (!dirty || !p.canEdit) return;
    const h = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [dirty, p.canEdit]);

  const set = <K extends keyof Values>(k: K, val: Values[K]) => setV((x) => ({ ...x, [k]: val }));
  const settings = settingsOf(v);
  const lastGood = useRef<RankingSettings>(p.initial.settings);
  if (settings) lastGood.current = settings;
  const pv = useMemo(
    () => preview(p.prs, lastGood.current, p.repos, v.on, p.plan.maxRepos),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [p.prs, p.repos, p.plan.maxRepos, v.on, settings?.mode, settings?.seniorTop, settings?.reviewTop, settings?.minScored],
  );
  const restoreDefaults = () =>
    setV((x) => ({
      ...x,
      mode: DEFAULTS.mode,
      senior: asPct(DEFAULTS.seniorTop),
      review: asPct(DEFAULTS.reviewTop),
      minScored: String(DEFAULTS.minScored),
      model: x.model ? toModelValues(MODEL_DEFAULTS) : null,
    }));
  const atDefaults =
    settings !== null && sameSettings(settings, DEFAULTS) && (!v.model || sameModelValues(v.model, toModelValues(MODEL_DEFAULTS)));
  const setModel = <K extends keyof ModelValues>(k: K, val: ModelValues[K]) =>
    setV((x) => (x.model ? { ...x, model: { ...x.model, [k]: val } } : x));
  const active = useScrollSpy(p.model ? IDS : IDS_WITHOUT_MODEL);

  const rankedCount = rankedByPlan(p.repos, v.on, p.plan.maxRepos).size;
  const onCount = p.repos.filter((r) => v.on.has(r.repo_id)).length;

  return (
    <>
      <header className="mb-8">
        <h1 className="text-2xl font-semibold tracking-tight">Settings</h1>
        <p className="mt-1.5 text-[13px] text-grey">
          <span className="font-medium text-nickel">{p.plan.label} plan</span>
          <Dot />
          {rankedCount} {rankedCount === 1 ? "repo" : "repos"} ranked
          {p.plan.maxRepos !== null && onCount > p.plan.maxRepos && (
            <>
              <Dot />
              {onCount - p.plan.maxRepos} outside the plan
            </>
          )}
          {p.canEdit && (
            <>
              <Dot />
              switch plan in the account menu
            </>
          )}
        </p>
      </header>

      <div className="grid items-start gap-6 lg:grid-cols-[11rem_minmax(0,1fr)] lg:gap-12">
        <nav aria-label="Settings sections" className="-mx-1 overflow-x-auto lg:sticky lg:top-8 lg:mx-0 lg:overflow-visible">
          <ul className="flex gap-1 px-1 lg:flex-col lg:px-0">
            {sections.map((s) => (
              <li key={s.id}>
                <a
                  href={`#${s.id}`}
                  aria-current={active === s.id ? "location" : undefined}
                  className={`block whitespace-nowrap rounded-md px-2.5 py-1.5 text-[13px] transition-colors ${active === s.id ? "bg-wash font-medium text-ink" : "text-grey hover:bg-wash hover:text-ink"}`}
                >
                  {s.title}
                </a>
              </li>
            ))}
          </ul>
        </nav>

        <form action={formAction} className="min-w-0 space-y-10" noValidate>
          {p.readOnlyNote}
          <fieldset disabled={!p.canEdit || pending} className="grid min-w-0 items-start gap-10 2xl:grid-cols-2 2xl:gap-x-10">
            <legend className="sr-only">Settings</legend>

            {/* General */}
            <Section id="general" title="General">
              <div className="px-4 py-4 sm:px-5">
                <p id="mode-label" className="text-[13.5px] font-medium">
                  Ranking order
                </p>
                <p className="mt-0.5 text-[12.5px] text-grey">Which PRs rise to the top of the queue.</p>
                <div role="radiogroup" aria-labelledby="mode-label" className="mt-3 grid gap-2 sm:grid-cols-2">
                  {RANKING_MODES.map((m) => (
                    <RadioCard
                      key={m}
                      name="mode"
                      value={m}
                      checked={v.mode === m}
                      onChange={() => set("mode", m)}
                      title={MODE_TEXT[m].title}
                      tag={MODE_LINE[m].tag}
                      line={MODE_LINE[m].line}
                    />
                  ))}
                </div>
                {v.mode !== savedMode && (
                  <p className="mt-3 text-[12.5px] leading-5 text-warn" role="status">
                    Switching restarts the bands: each repo needs {lastGood.current.minScored} PRs scored in the new order first.
                  </p>
                )}
                <details className="group mt-3">
                  <summary className="inline-flex cursor-pointer select-none items-center gap-1 text-[12.5px] text-grey hover:text-ink">
                    <Chevron />
                    How it&apos;s computed
                  </summary>
                  <dl className="mt-2 space-y-1.5 rounded-md bg-wash px-3 py-2.5 text-[12px] leading-5">
                    {RANKING_MODES.map((m) => (
                      <div key={m} className="flex flex-col gap-x-3 sm:flex-row">
                        <dt className="shrink-0 text-grey sm:w-36">{MODE_TEXT[m].title}</dt>
                        <dd className="font-mono text-[11.5px] text-nickel">{MODE_TEXT[m].formula}</dd>
                      </div>
                    ))}
                    <p className="pt-1 text-grey">Only the order changes. The model and its predictions are the same either way.</p>
                  </dl>
                </details>
              </div>
            </Section>

            {/* Bands */}
            <Section id="bands" title="Bands" description={`Each PR is placed among its repo's PRs scored in the last ${RECENT_DAYS} days.`}>
              <Row
                label={<BandLabel dot="bg-alert">Senior review</BandLabel>}
                htmlFor="senior_top_pct"
                help={`Top share of PRs, worth a senior reviewer first. Default ${asPct(DEFAULTS.seniorTop)}%.`}
                error={errors.senior_top}
              >
                <PercentField id="senior_top_pct" value={v.senior} onChange={(x) => set("senior", x)} error={errors.senior_top} />
              </Row>
              <Row
                label={<BandLabel dot="bg-warn">Review first</BandLabel>}
                htmlFor="review_top_pct"
                help={`Top share reviewed before the rest, senior included. Default ${asPct(DEFAULTS.reviewTop)}%.`}
                error={errors.review_top}
              >
                <PercentField id="review_top_pct" value={v.review} onChange={(x) => set("review", x)} error={errors.review_top} />
              </Row>
              <Row
                label="Minimum scored PRs"
                htmlFor="min_scored"
                help={`A repo's PRs stay Standard until it has this many. Default ${DEFAULTS.minScored}.`}
                error={errors.min_scored}
              >
                <NumberBox
                  id="min_scored"
                  value={v.minScored}
                  onChange={(x) => set("minScored", x)}
                  min={BOUNDS.minScored.min}
                  max={BOUNDS.minScored.max}
                  step={1}
                  unit="PRs"
                  error={errors.min_scored}
                />
              </Row>
              <BandsPreview pv={pv} minScored={lastGood.current.minScored} changed={dirty} />
            </Section>

            {/* Repositories */}
            <div className="min-w-0 2xl:col-start-2 2xl:row-span-3 2xl:row-start-1">
              <ReposSection repos={p.repos} on={v.on} setOn={(on) => set("on", on)} plan={p.plan} error={errors.repos} githubUrl={p.githubUrl} />
            </div>

            {/* AI review */}
            <Section id="ai-review" title="AI review">
              <Row label="Ask AI button on PR pages" htmlFor="ai_review" help="Off by default. An explanation is generated only when someone clicks; free test models may log prompts.">
                <Switch id="ai_review" name="ai_review" checked={v.aiReview} onChange={(x) => set("aiReview", x)} describedBy="ai_review-hint" />
              </Row>
            </Section>

            {/* Model (ADR 0039): status read-only, then the lifecycle and drift settings. */}
            <div className="min-w-0 space-y-10 2xl:col-span-2">
              {p.model && v.model && savedModel ? (
                <>
                  <ModelStatus
                    global={p.model.global}
                    repos={p.model.repos}
                    saved={savedModel}
                    repoModels={p.plan.repoModels}
                    today={p.model.today}
                    retrain={p.model.retrain}
                    canRetrain={p.canEdit}
                  />
                  <ModelSettingsSections v={v.model} set={setModel} errors={errors} repoModels={p.plan.repoModels} />
                </>
              ) : (
                <Section id="model" title="Model">
                  <p className="px-4 py-3.5 text-[12.5px] text-grey sm:px-5">
                    The model status could not be loaded, so its settings are hidden and kept as they are. Try again in a minute.
                  </p>
                </Section>
              )}
            </div>
          </fieldset>

          {p.canEdit && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-4 text-[12.5px] text-grey">
              <span>{savedLabel}</span>
              <button
                type="button"
                onClick={restoreDefaults}
                disabled={pending || atDefaults}
                title="Ranking, bands and model settings back to Riffle's defaults (not saved until you save)"
                className="rounded-md px-2 py-1 font-medium text-nickel hover:bg-wash hover:text-ink disabled:pointer-events-none disabled:opacity-40"
              >
                Restore defaults
              </button>
            </div>
          )}

          {p.canEdit && (dirty || pending) && (
            <div className="toast-in shadow-pop sticky bottom-4 z-20 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border bg-raised/95 px-4 py-2.5 backdrop-blur supports-[backdrop-filter]:bg-raised/85">
              <p className="mr-auto flex items-center gap-2 text-[13px] text-nickel" aria-live="polite">
                <span className="h-2 w-2 shrink-0 rounded-full bg-warn" aria-hidden />
                {pending ? "Saving changes" : valid ? "Unsaved changes" : "Fix the highlighted values to save"}
              </p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setV(baseline)}
                  disabled={pending}
                  className="rounded-md border bg-surface px-3 py-1.5 text-[13px] font-medium text-ink hover:border-nickel disabled:opacity-40"
                >
                  Discard
                </button>
                <button
                  type="submit"
                  disabled={!dirty || !valid || pending}
                  className="inline-flex min-w-[7.5rem] items-center justify-center gap-2 rounded-md border border-ink bg-ink px-3.5 py-1.5 text-[13px] font-medium text-bg hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {pending && <Spinner />}
                  {pending ? "Saving…" : "Save changes"}
                </button>
              </div>
            </div>
          )}
        </form>
      </div>
      <Toast toast={toast} onClose={() => setToast(null)} />
    </>
  );
}

// ---- pieces

/** The section whose heading was passed last while scrolling down (the first one at the top). */
function useScrollSpy(ids: readonly string[]) {
  const [active, setActive] = useState(ids[0]);
  useEffect(() => {
    const els = ids.map((id) => document.getElementById(id)).filter((e): e is HTMLElement => !!e);
    if (!els.length || typeof IntersectionObserver === "undefined") return;
    const seen = new Map<string, boolean>();
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) seen.set(e.target.id, e.isIntersecting);
        const first = ids.find((id) => seen.get(id));
        if (first) setActive(first);
      },
      { rootMargin: "-10% 0px -55% 0px" },
    );
    els.forEach((e) => io.observe(e));
    return () => io.disconnect();
  }, [ids]);
  return active;
}

export function Section({ id, title, description, aside, children }: { id: string; title: string; description?: string; aside?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="scroll-mt-8">
      <div className="mb-3 flex items-end justify-between gap-4">
        <div className="min-w-0">
          <h2 id={`${id}-title`} className="text-[15px] font-semibold">
            {title}
          </h2>
          {description && <p className="mt-0.5 text-[12.5px] text-grey">{description}</p>}
        </div>
        {aside}
      </div>
      <div className="divide-y rounded-lg border bg-surface">{children}</div>
    </section>
  );
}

/** One setting: label and one help line on the left, the control on the right (stacked when narrow). */
export function Row({
  label,
  htmlFor,
  help,
  error,
  children,
}: {
  label: React.ReactNode;
  htmlFor: string;
  help: string;
  error?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="px-4 py-3.5 sm:px-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-8">
        <div className="min-w-0">
          <label htmlFor={htmlFor} className="block cursor-pointer text-[13.5px] font-medium">
            {label}
          </label>
          <p id={`${htmlFor}-hint`} className="mt-0.5 text-[12.5px] leading-5 text-grey">
            {help}
          </p>
        </div>
        <div className="shrink-0">{children}</div>
      </div>
      {error && <FieldError id={`${htmlFor}-error`}>{error}</FieldError>}
    </div>
  );
}

function BandLabel({ dot, children }: { dot: string; children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center gap-2">
      <span className={`h-2 w-2 rounded-full ${dot}`} aria-hidden />
      {children}
    </span>
  );
}

const inputClass = (bad: boolean, extra = "") =>
  `tabular rounded-md border bg-bg px-2.5 py-1.5 text-[13.5px] text-ink shadow-[inset_0_1px_0_var(--rf-wash)] placeholder:text-grey hover:border-nickel focus-visible:border-transparent disabled:opacity-60 ${bad ? "border-alert" : ""} ${extra}`;

function FieldError({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    <p id={id} className="mt-2 text-[12.5px] text-alert sm:text-right">
      {children}
    </p>
  );
}

/** A percentage: a slider for the glance (hidden from assistive tech) and the number input that is the value. */
function PercentField({ id, value, onChange, error }: { id: string; value: string; onChange: (v: string) => void; error?: string }) {
  const n = Number(value);
  const clamped = Number.isFinite(n) ? Math.min(50, Math.max(0, n)) : 0;
  return (
    <div className="flex items-center gap-4">
      <input
        type="range"
        min={0}
        max={50}
        step={0.5}
        value={clamped}
        onChange={(e) => onChange(e.target.value)}
        aria-hidden
        tabIndex={-1}
        className="rf-range w-full min-w-0 sm:w-52"
        style={{ "--p": `${(clamped / 50) * 100}%` } as React.CSSProperties}
      />
      <NumberBox id={id} value={value} onChange={onChange} min={0} max={100} step={0.5} unit="%" error={error} decimal />
    </div>
  );
}

/** A number in a field box: the input, its unit, and small steppers. The input is the value. */
export function NumberBox({
  id,
  value,
  onChange,
  min,
  max,
  step,
  unit,
  error,
  decimal,
  decimals = 2,
  wide,
}: {
  id: string;
  value: string;
  onChange: (v: string) => void;
  min: number;
  max: number;
  step: number;
  unit: string;
  error?: string;
  decimal?: boolean;
  /** Decimal places the steppers round to. */
  decimals?: number;
  /** A wider input, for values like 100000 or 0.005. */
  wide?: boolean;
}) {
  const bump = (d: number) => {
    const n = Number(value);
    const next = Math.min(max, Math.max(min, (Number.isFinite(n) ? n : min) + d));
    const f = 10 ** decimals;
    onChange(String(Math.round(next * f) / f));
  };
  const btn =
    "flex h-full w-7 items-center justify-center text-grey transition-colors hover:bg-wash hover:text-ink disabled:pointer-events-none disabled:opacity-40";
  return (
    <div
      className={`flex h-8 shrink-0 items-stretch overflow-hidden rounded-md border bg-bg transition-colors focus-within:border-transparent focus-within:shadow-[0_0_0_2px_var(--rf-focus)] hover:border-nickel ${error ? "border-alert" : ""}`}
    >
      <button type="button" tabIndex={-1} aria-hidden onClick={() => bump(-step)} className={`${btn} border-r`}>
        <svg viewBox="0 0 10 10" className="h-2.5 w-2.5"><path d="M2 5h6" stroke="currentColor" strokeWidth="1.5" /></svg>
      </button>
      <input
        id={id}
        name={id}
        type="number"
        inputMode={decimal ? "decimal" : "numeric"}
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-invalid={!!error}
        aria-describedby={`${id}-hint${error ? ` ${id}-error` : ""}`}
        className={`rf-num tabular ${wide ? "w-16" : "w-12"} bg-transparent px-1 text-right text-[13.5px] text-ink outline-none disabled:opacity-60`}
      />
      <span className="flex items-center pl-1 pr-2 text-[12.5px] text-grey" aria-hidden>
        {unit}
      </span>
      <button type="button" tabIndex={-1} aria-hidden onClick={() => bump(step)} className={`${btn} border-l`}>
        <svg viewBox="0 0 10 10" className="h-2.5 w-2.5"><path d="M2 5h6M5 2v6" stroke="currentColor" strokeWidth="1.5" /></svg>
      </button>
    </div>
  );
}

/** The bands these settings would give the open PRs now, as one line. */
function BandsPreview({ pv, minScored, changed }: { pv: ReturnType<typeof preview>; minScored: number; changed: boolean }) {
  const { counts, open } = pv;
  const unranked = counts.repo_disabled + counts.plan_limit;
  return (
    <div className="rounded-b-lg bg-wash/60 px-4 py-3 text-[12.5px] leading-5 sm:px-5" aria-live="polite">
      {open === 0 ? (
        <p className="text-grey">No open PRs with a prediction yet. The preview fills in as PRs are scored.</p>
      ) : (
        <>
          <p className="tabular flex flex-wrap items-center gap-x-1.5 text-nickel">
            <span className="font-medium text-ink">{changed ? "With changes:" : "Now:"}</span>
            <Count dot="bg-alert" n={counts.senior_recommended} label="senior" />
            <Dot />
            <Count dot="bg-warn" n={counts.review_first} label="review first" />
            <Dot />
            <Count dot="bg-grey" n={counts.standard} label="standard" />
            {unranked > 0 && (
              <>
                <Dot />
                <Count dot="bg-nowhere" n={unranked} label="unranked" />
              </>
            )}
            <span className="text-grey">
              of {open} open {open === 1 ? "PR" : "PRs"}
            </span>
          </p>
          {pv.reposBelowMinimum > 0 && (
            <p className="mt-1 text-grey">
              {pv.reposBelowMinimum} {pv.reposBelowMinimum === 1 ? "repo has" : "repos have"} fewer than {minScored} scored PRs, so{" "}
              {pv.reposBelowMinimum === 1 ? "its" : "their"} PRs stay Standard.
            </p>
          )}
        </>
      )}
    </div>
  );
}

function Count({ dot, n, label }: { dot: string; n: number; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className={`h-1.5 w-1.5 rounded-full ${dot}`} aria-hidden />
      <span className="font-medium text-ink">{n}</span> {label}
    </span>
  );
}

/** One choice of a radio group, as a card: a ring, a title with an optional tag, and one line. */
export function RadioCard({
  name,
  value,
  checked,
  onChange,
  title,
  tag,
  line,
}: {
  name: string;
  value: string;
  checked: boolean;
  onChange: () => void;
  title: string;
  tag?: string;
  line: string;
}) {
  return (
    <label
      className={`relative flex cursor-pointer items-start gap-3 rounded-md border px-3.5 py-3 transition-colors has-[:disabled]:cursor-default has-[:disabled]:opacity-60 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-[var(--rf-focus)] ${checked ? "border-accent bg-accent-wash shadow-[0_0_0_1px_var(--rf-accent)]" : "hover:border-nickel/60 hover:bg-wash"}`}
    >
      <input type="radio" name={name} value={value} checked={checked} onChange={onChange} className="sr-only" />
      <span
        aria-hidden
        className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border-[1.5px] transition-colors ${checked ? "border-accent" : "border-grey"}`}
      >
        {checked && <span className="h-2 w-2 rounded-full bg-accent" />}
      </span>
      <span className="min-w-0">
        <span className="flex items-center gap-2">
          <span className="text-[13.5px] font-medium">{title}</span>
          {tag && <span className="text-[11.5px] text-grey">{tag}</span>}
        </span>
        <span className="mt-0.5 block text-[12.5px] leading-5 text-nickel">{line}</span>
      </span>
    </label>
  );
}

export function Dot() {
  return (
    <span className="mx-1.5 text-grey/70" aria-hidden>
      ·
    </span>
  );
}

export function Switch({
  id,
  name,
  value,
  checked,
  onChange,
  label,
  describedBy,
}: {
  id: string;
  name: string;
  value?: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  /** An accessible name, when no <label> points at the switch. */
  label?: string;
  describedBy?: string;
}) {
  return (
    <span className="relative inline-flex shrink-0">
      <input
        id={id}
        name={name}
        value={value ?? "on"}
        type="checkbox"
        role="switch"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        aria-label={label}
        aria-describedby={describedBy}
        className="peer absolute inset-0 z-10 cursor-pointer opacity-0 disabled:cursor-default"
      />
      <span
        aria-hidden
        className="block h-6 w-11 rounded-full bg-stroke shadow-[inset_0_1px_2px_rgba(0,0,0,0.15)] transition-colors duration-200 peer-hover:bg-nickel/40 peer-checked:bg-accent peer-checked:peer-hover:bg-accent/90 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[var(--rf-focus)] peer-disabled:opacity-50"
      />
      <span
        aria-hidden
        className="pointer-events-none absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-white shadow-[0_1px_3px_rgba(0,0,0,0.3)] transition-transform duration-200 ease-out peer-checked:translate-x-5 motion-reduce:transition-none"
      />
    </span>
  );
}

function ReposSection({
  repos,
  on,
  setOn,
  plan,
  error,
  githubUrl,
}: {
  repos: PreviewRepo[];
  on: Set<number>;
  setOn: (on: Set<number>) => void;
  plan: PlanInfo;
  error?: string;
  githubUrl: string;
}) {
  const [q, setQ] = useState("");
  const needle = q.trim().toLowerCase();
  const visible = (r: PreviewRepo) => !needle || r.full_name.toLowerCase().includes(needle);
  const shown = repos.filter(visible);
  const ranked = rankedByPlan(repos, on, plan.maxRepos);
  const onCount = repos.filter((r) => on.has(r.repo_id)).length;
  const all = (state: boolean) => {
    const next = new Set(on);
    for (const r of shown) {
      if (state) next.add(r.repo_id);
      else next.delete(r.repo_id);
    }
    setOn(next);
  };
  return (
    <Section
      id="repositories"
      title="Repositories"
      description="A repo turned off is still listed in the queue, without a rank or band."
      aside={
        <a href={githubUrl} className="shrink-0 text-[12.5px] font-medium text-grey hover:text-ink hover:underline">
          Manage access on GitHub
        </a>
      }
    >
      {repos.length === 0 ? (
        <p className="px-4 py-8 text-center text-[13px] text-grey">No repositories yet. Choose them on GitHub; they appear here within a minute.</p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 px-3 py-2.5 sm:px-4">
            <div className="relative min-w-0 flex-1 basis-48">
              <svg viewBox="0 0 16 16" className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-grey" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>
                <circle cx="7" cy="7" r="4.5" />
                <path d="M10.5 10.5L14 14" strokeLinecap="round" />
              </svg>
              <input
                type="search"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder={`Search ${repos.length} ${repos.length === 1 ? "repo" : "repos"}`}
                aria-label="Search repositories"
                className={inputClass(false, "h-8 w-full py-0 pl-8 text-[13px]")}
              />
            </div>
            <span className="tabular text-[12.5px] text-grey" aria-live="polite">
              {onCount} of {repos.length} on
            </span>
            <span className="inline-flex h-8 overflow-hidden rounded-md border bg-bg text-[12.5px] font-medium">
              <button type="button" onClick={() => all(true)} className="px-3 text-nickel transition-colors hover:bg-wash hover:text-ink">
                {needle ? "Shown on" : "All on"}
              </button>
              <button type="button" onClick={() => all(false)} className="border-l px-3 text-nickel transition-colors hover:bg-wash hover:text-ink">
                {needle ? "Shown off" : "All off"}
              </button>
            </span>
          </div>
          <div className="max-h-[24rem] overflow-y-auto overscroll-contain 2xl:max-h-[44rem]">
            <ul className="divide-y">
              {repos.map((r) => {
                const isOn = on.has(r.repo_id);
                const inPlan = ranked.has(r.full_name.toLowerCase());
                return (
                  <li key={r.repo_id} hidden={!visible(r)} className="flex items-center gap-3 px-3 py-2.5 transition-colors hover:bg-wash/60 sm:px-4">
                    <input type="hidden" name="repo_shown" value={r.repo_id} />
                    <label htmlFor={`repo-${r.repo_id}`} className={`min-w-0 flex-1 cursor-pointer truncate font-mono text-[12.5px] ${isOn ? "text-ink" : "text-grey"}`}>
                      {r.full_name}
                    </label>
                    {isOn && plan.maxRepos !== null && (
                      <span
                        className={`shrink-0 rounded-full px-2 py-px text-[11.5px] ${inPlan ? "bg-accent-wash text-accent" : "bg-wash text-grey"}`}
                        title={inPlan ? undefined : `The ${plan.label} plan ranks ${plan.maxRepos} repos: those ranked first, then the earliest added.`}
                      >
                        {inPlan ? "ranked" : `outside ${plan.label}'s ${plan.maxRepos}`}
                      </span>
                    )}
                    <Switch
                      id={`repo-${r.repo_id}`}
                      name="repo_on"
                      value={String(r.repo_id)}
                      checked={isOn}
                      onChange={(x) => {
                        const next = new Set(on);
                        if (x) next.add(r.repo_id);
                        else next.delete(r.repo_id);
                        setOn(next);
                      }}
                    />
                  </li>
                );
              })}
              {shown.length === 0 && <li className="px-4 py-6 text-center text-[13px] text-grey">No repository matches &ldquo;{q}&rdquo;.</li>}
            </ul>
          </div>
          {error && (
            <div className="px-4 pb-3">
              <FieldError id="repos-error">{error}</FieldError>
            </div>
          )}
        </>
      )}
    </Section>
  );
}

function Toast({ toast, onClose }: { toast: SaveState | null; onClose: () => void }) {
  return (
    <div className="pointer-events-none fixed inset-x-4 bottom-20 z-50 flex justify-center sm:inset-x-auto sm:bottom-6 sm:right-6" aria-live="polite" role="status">
      {toast && (
        <div
          key={toast.at}
          className={`toast-in shadow-pop pointer-events-auto flex w-full max-w-sm items-start gap-3 rounded-lg border border-l-2 bg-raised px-4 py-3 text-[13px] ${toast.status === "error" ? "border-l-alert" : "border-l-accent"}`}
        >
          <span className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[10px] font-bold text-bg ${toast.status === "error" ? "bg-alert" : "bg-accent"}`} aria-hidden>
            {toast.status === "error" ? "!" : "✓"}
          </span>
          <p className="min-w-0 flex-1 leading-5 text-ink">{toast.message}</p>
          <button type="button" onClick={onClose} className="-m-1 rounded p-1 text-grey hover:text-ink" aria-label="Dismiss">
            <svg viewBox="0 0 12 12" className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>
              <path d="M2 2l8 8M10 2l-8 8" strokeLinecap="round" />
            </svg>
          </button>
        </div>
      )}
    </div>
  );
}

function Spinner() {
  return <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-bg/40 border-t-bg motion-reduce:animate-none" aria-hidden />;
}

function Chevron() {
  return (
    <svg viewBox="0 0 12 12" className="h-3 w-3 transition-transform group-open:rotate-90 motion-reduce:transition-none" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>
      <path d="M4.5 2.5L8 6l-3.5 3.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
