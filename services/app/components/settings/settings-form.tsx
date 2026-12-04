"use client";
// The Settings page's form (ADR 0036). One <form> posting to the saveSettings Server Action, so it
// also submits before hydration; the controls are controlled only to drive the live preview, the
// unsaved-changes bar and "Restore defaults". Every value is checked again on the server.
import { useActionState, useEffect, useMemo, useRef, useState } from "react";
import type { SaveState } from "@/app/i/[installation]/settings/actions";
import {
  asPct,
  BOUNDS,
  DEFAULTS,
  MODE_TEXT,
  preview,
  RANKING_MODES,
  rankedByPlan,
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
  /** The read-only note, the plan card and the installation card, rendered on the server. */
  readOnlyNote?: React.ReactNode;
  aside: React.ReactNode;
}

interface Values {
  mode: RankingMode;
  senior: string; // percent, as typed
  review: string;
  minScored: string;
  aiReview: boolean;
  on: Set<number>;
}

const toValues = (s: RankingSettings, aiReview: boolean, on: Set<number>): Values => ({
  mode: s.mode,
  senior: asPct(s.seniorTop),
  review: asPct(s.reviewTop),
  minScored: String(s.minScored),
  aiReview,
  on: new Set(on),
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
  return true;
}

/** Client-side checks, the same as the server's (lib/settings-model.ts parseForm), shown as you type. */
function localErrors(v: Values): FieldErrors {
  const e: FieldErrors = {};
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

export function SettingsForm(p: Props) {
  const initialOn = useMemo(() => new Set(p.repos.filter((r) => r.enabled).map((r) => r.repo_id)), [p.repos]);
  const [baseline, setBaseline] = useState<Values>(() => toValues(p.initial.settings, p.initial.aiReview, initialOn));
  const [v, setV] = useState<Values>(baseline);
  const [state, formAction, pending] = useActionState(p.action, INITIAL_STATE);
  const [toast, setToast] = useState<SaveState | null>(null);
  const [savedLabel, setSavedLabel] = useState(p.savedLabel);
  const [savedMode, setSavedMode] = useState(p.savedMode);
  const lastAt = useRef(0);

  useEffect(() => {
    if (!state.at || state.at === lastAt.current) return;
    lastAt.current = state.at;
    setToast(state);
    if (state.status === "saved") {
      setBaseline(v);
      setSavedLabel("Saved just now");
      setSavedMode(v.mode);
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
  const errors: FieldErrors = { ...(state.status === "error" && !dirty ? state.errors : {}), ...localErrors(v) };
  const valid = Object.keys(localErrors(v)).length === 0;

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
    setV((x) => ({ ...x, mode: DEFAULTS.mode, senior: asPct(DEFAULTS.seniorTop), review: asPct(DEFAULTS.reviewTop), minScored: String(DEFAULTS.minScored) }));
  const atDefaults = settings !== null && sameSettings(settings, DEFAULTS);

  const previewCard = <PreviewCard pv={pv} minScored={lastGood.current.minScored} changed={dirty} />;

  return (
    <>
      <form action={formAction} className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_20rem] 2xl:grid-cols-[minmax(0,1fr)_22rem]" noValidate>
        <div className="min-w-0 space-y-6">
          {p.readOnlyNote}
          <fieldset disabled={!p.canEdit || pending} className="min-w-0 space-y-6">
            <legend className="sr-only">Settings</legend>

            {/* Ranking */}
            <Section
              id="ranking"
              title="Ranking"
              description="How each PR's rank is made from the model's predictions. Only the order changes: the model reads the same inputs either way."
            >
              <div role="radiogroup" aria-labelledby="ranking" className="grid gap-3 md:grid-cols-2">
                {RANKING_MODES.map((m) => (
                  <label
                    key={m}
                    className={`group relative flex cursor-pointer flex-col gap-2 rounded-lg border p-4 transition-colors has-[:disabled]:cursor-default ${v.mode === m ? "border-ink bg-surface shadow-[inset_0_0_0_1px_var(--color-ink)]" : "bg-surface hover:border-nickel"}`}
                  >
                    <input
                      type="radio"
                      name="mode"
                      value={m}
                      checked={v.mode === m}
                      onChange={() => set("mode", m)}
                      className="peer sr-only"
                    />
                    <span className="flex items-center gap-2.5">
                      <span
                        aria-hidden
                        className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${v.mode === m ? "border-ink" : "border-grey"} peer-focus-visible:outline-2`}
                      >
                        {v.mode === m && <span className="h-2 w-2 rounded-full bg-ink" />}
                      </span>
                      <span className="text-[14px] font-semibold">{MODE_TEXT[m].title}</span>
                      {m === "merge_first" && <Tag>Default</Tag>}
                      {m === "risk_first" && <Tag tone="warn">Experimental</Tag>}
                    </span>
                    <code className="block rounded-md bg-wash px-2.5 py-1.5 font-mono text-[11.5px] leading-5 text-nickel">
                      rank = {MODE_TEXT[m].formula}
                    </code>
                    <span className="text-[13px] leading-5 text-nickel">{MODE_TEXT[m].body}</span>
                    <span className="pointer-events-none absolute inset-0 rounded-lg peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[var(--rf-focus)]" aria-hidden />
                  </label>
                ))}
              </div>
              {v.mode !== savedMode && (
                <p className="mt-3 flex gap-2 text-[13px] leading-5 text-warn">
                  <InfoIcon />
                  <span>
                    Ranks of different modes cannot be compared, so the bands start again: each repository needs{" "}
                    {lastGood.current.minScored} PRs scored in the new mode before its PRs leave Standard. The queue
                    shows each mode in its own list meanwhile.
                  </span>
                </p>
              )}
            </Section>

            {/* Bands */}
            <Section
              id="bands"
              title="Bands"
              description="Each ranked PR is placed against the other PRs of its repository scored in the last 90 days. Bands only label the queue: every PR is still reviewed."
            >
              <BandScale senior={Number(v.senior) || 0} review={Number(v.review) || 0} />
              <div className="mt-5 grid gap-5 md:grid-cols-2">
                <PercentField
                  id="senior_top_pct"
                  label="Senior review"
                  hint="Highest-ranked share, worth a senior reviewer's eyes first."
                  dot="bg-alert"
                  value={v.senior}
                  onChange={(x) => set("senior", x)}
                  error={errors.senior_top}
                  defaultPct={asPct(DEFAULTS.seniorTop)}
                />
                <PercentField
                  id="review_top_pct"
                  label="Review first"
                  hint="Highest-ranked share reviewed before the rest; includes senior review."
                  dot="bg-warn"
                  value={v.review}
                  onChange={(x) => set("review", x)}
                  error={errors.review_top}
                  defaultPct={asPct(DEFAULTS.reviewTop)}
                />
              </div>
              <div className="mt-5 border-t pt-5">
                <label htmlFor="min_scored" className="block text-[13px] font-medium">
                  Scored PRs before bands start
                </label>
                <p id="min_scored-hint" className="mt-0.5 text-[12.5px] text-grey">
                  Until a repository has this many other PRs scored in 90 days, its PRs are Standard. Default{" "}
                  {DEFAULTS.minScored}.
                </p>
                <div className="mt-2 flex items-center gap-2">
                  <input
                    id="min_scored"
                    name="min_scored"
                    type="number"
                    inputMode="numeric"
                    min={BOUNDS.minScored.min}
                    max={BOUNDS.minScored.max}
                    step={1}
                    value={v.minScored}
                    onChange={(e) => set("minScored", e.target.value)}
                    aria-invalid={!!errors.min_scored}
                    aria-describedby={`min_scored-hint${errors.min_scored ? " min_scored-error" : ""}`}
                    className={inputClass(!!errors.min_scored, "w-28")}
                  />
                  <span className="text-[13px] text-grey">PRs</span>
                </div>
                {errors.min_scored && <FieldError id="min_scored-error">{errors.min_scored}</FieldError>}
              </div>
              <div className="mt-5 xl:hidden">{previewCard}</div>
            </Section>

            {/* Repositories */}
            <ReposSection repos={p.repos} on={v.on} setOn={(on) => set("on", on)} plan={p.plan} error={errors.repos} />

            {/* AI summary */}
            <Section
              id="ai"
              title="AI summary"
              description="An optional short summary and review checklist on each PR's page in this dashboard. It never changes a rank or a band, and is never posted on GitHub."
            >
              <Switch
                id="ai_review"
                name="ai_review"
                checked={v.aiReview}
                onChange={(x) => set("aiReview", x)}
                label="Write an AI summary for each ranked PR"
                hint={
                  <>
                    Off by default. When on, and only while this Riffle&apos;s explainer service is running with an LLM
                    provider configured, the PR&apos;s title and diff (at most 12,000 characters, secret-looking lines
                    redacted, key and <code className="font-mono">.env</code> files left out) are sent to that provider.
                    Nothing is sent while it is off.
                  </>
                }
              />
            </Section>
          </fieldset>

          {p.canEdit && (
            // Sticky only while there is something to save; at rest it sits after the last section.
            <div
              className={`z-20 rounded-lg border px-4 py-3 ${dirty || pending ? "shadow-pop sticky bottom-3 bg-raised/95 backdrop-blur supports-[backdrop-filter]:bg-raised/85" : "bg-surface"}`}
            >
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <p className="mr-auto flex min-w-0 items-center gap-2 text-[13px] text-nickel" aria-live="polite">
                  {dirty ? (
                    <>
                      <span className="h-2 w-2 shrink-0 rounded-full bg-warn" aria-hidden />
                      Unsaved changes
                    </>
                  ) : (
                    <>
                      <span className="h-2 w-2 shrink-0 rounded-full bg-accent" aria-hidden />
                      <span className="truncate">{savedLabel}</span>
                    </>
                  )}
                </p>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={restoreDefaults}
                    disabled={pending || atDefaults}
                    title="Ranking and bands back to Riffle's defaults (not saved until you save)"
                    className="rounded-md px-2.5 py-1.5 text-[13px] font-medium text-nickel hover:bg-wash hover:text-ink disabled:pointer-events-none disabled:opacity-40"
                  >
                    Restore defaults
                  </button>
                  {dirty && (
                    <button
                      type="button"
                      onClick={() => setV(baseline)}
                      disabled={pending}
                      className="rounded-md border bg-surface px-3 py-1.5 text-[13px] font-medium text-ink hover:border-nickel disabled:opacity-40"
                    >
                      Discard
                    </button>
                  )}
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
            </div>
          )}
        </div>

        <aside className="space-y-6 xl:sticky xl:top-8" aria-label="Preview and plan">
          <div className="hidden xl:block">{previewCard}</div>
          {p.aside}
        </aside>
      </form>
      <Toast toast={toast} onClose={() => setToast(null)} />
    </>
  );
}

// ---- pieces

function Section({ id, title, description, children }: { id: string; title: string; description: string; children: React.ReactNode }) {
  return (
    <section aria-labelledby={id} className="scroll-mt-20 rounded-lg border bg-surface">
      <header className="border-b px-4 py-3.5 sm:px-5">
        <h2 id={id} className="text-[15px] font-semibold">
          {title}
        </h2>
        <p className="mt-0.5 text-[13px] leading-5 text-grey">{description}</p>
      </header>
      <div className="px-4 py-4 sm:px-5 sm:py-5">{children}</div>
    </section>
  );
}

function Tag({ children, tone = "neutral" }: { children: React.ReactNode; tone?: "neutral" | "warn" }) {
  return (
    <span
      className={`eyebrow rounded-[4px] border px-1.5 py-px ${tone === "warn" ? "border-warn/30 bg-warn-wash text-warn" : "text-grey"}`}
    >
      {children}
    </span>
  );
}

const inputClass = (bad: boolean, extra = "") =>
  `tabular rounded-md border bg-bg px-2.5 py-1.5 text-[14px] text-ink shadow-[inset_0_1px_0_var(--rf-wash)] placeholder:text-grey hover:border-nickel focus-visible:border-transparent disabled:opacity-60 ${bad ? "border-alert" : ""} ${extra}`;

function FieldError({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    <p id={id} className="mt-1.5 text-[12.5px] text-alert">
      {children}
    </p>
  );
}

function PercentField({
  id,
  label,
  hint,
  dot,
  value,
  onChange,
  error,
  defaultPct,
}: {
  id: string;
  label: string;
  hint: string;
  dot: string;
  value: string;
  onChange: (v: string) => void;
  error?: string;
  defaultPct: string;
}) {
  const n = Number(value);
  return (
    <div>
      <label htmlFor={id} className="flex items-center gap-2 text-[13px] font-medium">
        <span className={`h-2 w-2 rounded-full ${dot}`} aria-hidden />
        {label}
      </label>
      <p id={`${id}-hint`} className="mt-0.5 text-[12.5px] text-grey">
        {hint} Default {defaultPct}%.
      </p>
      <div className="mt-2 flex items-center gap-3">
        <div className="relative">
          <input
            id={id}
            name={id}
            type="number"
            inputMode="decimal"
            min={0}
            max={100}
            step={0.5}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            aria-invalid={!!error}
            aria-describedby={`${id}-hint${error ? ` ${id}-error` : ""}`}
            className={inputClass(!!error, "w-24 pr-7")}
          />
          <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[13px] text-grey" aria-hidden>
            %
          </span>
        </div>
        <input
          type="range"
          min={0}
          max={50}
          step={0.5}
          value={Number.isFinite(n) ? Math.min(50, Math.max(0, n)) : 0}
          onChange={(e) => onChange(e.target.value)}
          aria-hidden
          tabIndex={-1}
          className="h-1.5 min-w-0 flex-1 cursor-pointer accent-[var(--color-ink)] disabled:cursor-default"
        />
      </div>
      {error && <FieldError id={`${id}-error`}>{error}</FieldError>}
    </div>
  );
}

/** The two cut-offs on one 0–100% scale of a repository's recent ranks, highest on the left. */
function BandScale({ senior, review }: { senior: number; review: number }) {
  const s = Math.min(100, Math.max(0, senior));
  const r = Math.min(100, Math.max(s, review));
  return (
    <div aria-hidden>
      <div className="flex h-3 overflow-hidden rounded-full bg-wash">
        <span className="bg-alert transition-[width] duration-200" style={{ width: `${s}%` }} />
        <span className="bg-warn transition-[width] duration-200" style={{ width: `${r - s}%` }} />
      </div>
      <div className="mt-1.5 flex justify-between text-[11.5px] text-grey">
        <span>Highest rank</span>
        <span className="tabular">
          {s}% senior · {Math.round((r - s) * 100) / 100}% review first · {Math.round((100 - r) * 100) / 100}% standard
        </span>
        <span className="hidden sm:inline">Lowest</span>
      </div>
    </div>
  );
}

function Switch({
  id,
  name,
  value,
  checked,
  onChange,
  label,
  hint,
  compact,
}: {
  id: string;
  name: string;
  value?: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  label: React.ReactNode;
  hint?: React.ReactNode;
  compact?: boolean;
}) {
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <label htmlFor={id} className={`block cursor-pointer ${compact ? "truncate text-[13.5px]" : "text-[13.5px] font-medium"}`}>
          {label}
        </label>
        {hint && (
          <p id={`${id}-hint`} className="mt-1 text-[12.5px] leading-5 text-grey">
            {hint}
          </p>
        )}
      </div>
      <span className="relative inline-flex shrink-0">
        <input
          id={id}
          name={name}
          value={value ?? "on"}
          type="checkbox"
          role="switch"
          checked={checked}
          onChange={(e) => onChange(e.target.checked)}
          aria-describedby={hint ? `${id}-hint` : undefined}
          className="peer absolute inset-0 z-10 cursor-pointer opacity-0 disabled:cursor-default"
        />
        <span
          aria-hidden
          className="block h-5 w-9 rounded-full border border-stroke bg-wash transition-colors duration-150 peer-checked:border-accent peer-checked:bg-accent peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[var(--rf-focus)] peer-disabled:opacity-60"
        />
        <span
          aria-hidden
          className="pointer-events-none absolute left-[3px] top-[3px] h-3.5 w-3.5 rounded-full bg-surface shadow-[0_1px_2px_rgba(0,0,0,0.3)] transition-transform duration-150 peer-checked:translate-x-4 motion-reduce:transition-none"
        />
      </span>
    </div>
  );
}

function ReposSection({
  repos,
  on,
  setOn,
  plan,
  error,
}: {
  repos: PreviewRepo[];
  on: Set<number>;
  setOn: (on: Set<number>) => void;
  plan: PlanInfo;
  error?: string;
}) {
  const [q, setQ] = useState("");
  const needle = q.trim().toLowerCase();
  const visible = (r: PreviewRepo) => !needle || r.full_name.toLowerCase().includes(needle);
  const shown = repos.filter(visible);
  const ranked = rankedByPlan(repos, on, plan.maxRepos);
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
      description="Turn ranking off for a repository and its PRs are still scored and listed in the queue, without a rank or band. Riffle never hides a pull request."
    >
      {repos.length === 0 ? (
        <p className="rounded-md border border-dashed px-4 py-6 text-center text-[13px] text-grey">
          No repositories yet. Choose them on GitHub (Installation, below); they appear here within a minute.
        </p>
      ) : (
        <>
          {plan.maxRepos !== null && (
            <p className="mb-3 flex gap-2 text-[13px] leading-5 text-nickel">
              <InfoIcon />
              <span>
                The {plan.label} plan ranks {plan.maxRepos} of the repositories that are on: those ranked first, then the earliest added. Turning one off
                frees its place for the next.
              </span>
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-0 flex-1 basis-56">
              <svg viewBox="0 0 16 16" className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-grey" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>
                <circle cx="7" cy="7" r="4.5" />
                <path d="M10.5 10.5L14 14" strokeLinecap="round" />
              </svg>
              <input
                type="search"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="Filter repositories"
                aria-label="Filter repositories"
                className={inputClass(false, "w-full pl-8")}
              />
            </div>
            <span className="tabular text-[12.5px] text-grey" aria-live="polite">
              {repos.filter((r) => on.has(r.repo_id)).length} of {repos.length} on
            </span>
            <span className="flex gap-1">
              <button type="button" onClick={() => all(true)} className="rounded-md px-2 py-1 text-[12.5px] font-medium text-nickel hover:bg-wash hover:text-ink disabled:opacity-40">
                {needle ? "Turn shown on" : "All on"}
              </button>
              <button type="button" onClick={() => all(false)} className="rounded-md px-2 py-1 text-[12.5px] font-medium text-nickel hover:bg-wash hover:text-ink disabled:opacity-40">
                {needle ? "Turn shown off" : "All off"}
              </button>
            </span>
          </div>
          <ul className="mt-3 max-h-[26rem] divide-y overflow-y-auto rounded-md border">
            {repos.map((r) => {
              const isOn = on.has(r.repo_id);
              const outside = isOn && !ranked.has(r.full_name.toLowerCase());
              return (
                <li key={r.repo_id} hidden={!visible(r)} className="px-3 py-2.5">
                  <input type="hidden" name="repo_shown" value={r.repo_id} />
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
                    compact
                    label={
                      <span className="flex min-w-0 items-center gap-2">
                        <span className={`truncate font-mono text-[12.5px] ${isOn ? "text-ink" : "text-grey"}`}>{r.full_name}</span>
                        {!isOn && <span className="eyebrow shrink-0 text-grey">Off</span>}
                        {outside && (
                          <span className="eyebrow shrink-0 rounded-[4px] border border-warn/30 bg-warn-wash px-1 text-warn" title={`Outside the ${plan.label} plan's ${plan.maxRepos} ranked repositories`}>
                            Outside plan
                          </span>
                        )}
                      </span>
                    }
                  />
                </li>
              );
            })}
            {shown.length === 0 && <li className="px-3 py-6 text-center text-[13px] text-grey">No repository matches &ldquo;{q}&rdquo;.</li>}
          </ul>
          {error && <FieldError id="repos-error">{error}</FieldError>}
        </>
      )}
    </Section>
  );
}

const PREVIEW_ROWS = [
  { key: "senior_recommended", label: "Senior review", dot: "bg-alert" },
  { key: "review_first", label: "Review first", dot: "bg-warn" },
  { key: "standard", label: "Standard", dot: "bg-grey" },
  { key: "repo_disabled", label: "Unranked: repository off", dot: "bg-nowhere" },
  { key: "plan_limit", label: "Unranked: outside plan", dot: "bg-nowhere" },
] as const;

function PreviewCard({ pv, minScored, changed }: { pv: ReturnType<typeof preview>; minScored: number; changed: boolean }) {
  const { counts, open } = pv;
  const sentence =
    open === 0 ? null : (
      <>
        With these settings,{" "}
        <strong className="font-semibold text-ink">
          {counts.senior_recommended} of your {open} open {open === 1 ? "PR" : "PRs"}
        </strong>{" "}
        would be Senior review and <strong className="font-semibold text-ink">{counts.review_first}</strong> Review first.
      </>
    );
  return (
    <section aria-labelledby="preview" className="rounded-lg border bg-surface">
      <header className="flex items-center justify-between border-b px-4 py-3">
        <h2 id="preview" className="text-[14px] font-semibold">
          Preview
        </h2>
        <span className={`eyebrow ${changed ? "text-warn" : "text-grey"}`}>{changed ? "Unsaved" : "Current"}</span>
      </header>
      <div className="space-y-3 px-4 py-4" aria-live="polite">
        {open === 0 ? (
          <p className="text-[13px] leading-5 text-grey">
            No open PRs with a prediction yet. The preview fills in as pull requests are scored.
          </p>
        ) : (
          <>
            <p className="text-[13.5px] leading-6 text-nickel">{sentence}</p>
            <div className="flex h-2 overflow-hidden rounded-full bg-wash" aria-hidden>
              {PREVIEW_ROWS.map((r) =>
                counts[r.key] ? <span key={r.key} className={`${r.dot} transition-[width] duration-200`} style={{ width: `${(counts[r.key] / open) * 100}%` }} /> : null,
              )}
            </div>
            <dl className="space-y-1 text-[12.5px]">
              {PREVIEW_ROWS.filter((r) => r.key.startsWith("repo_") || r.key === "plan_limit" ? counts[r.key] > 0 : true).map((r) => (
                <div key={r.key} className="flex items-center justify-between gap-3">
                  <dt className="flex items-center gap-1.5 text-nickel">
                    <span className={`h-2 w-2 rounded-sm ${r.dot}`} aria-hidden />
                    {r.label}
                  </dt>
                  <dd className="tabular font-medium">{counts[r.key]}</dd>
                </div>
              ))}
            </dl>
            {pv.reposBelowMinimum > 0 && (
              <p className="text-[12.5px] leading-5 text-grey">
                {pv.reposBelowMinimum} {pv.reposBelowMinimum === 1 ? "repository has" : "repositories have"} fewer than{" "}
                {minScored} other scored PRs, so {pv.reposBelowMinimum === 1 ? "its" : "their"} PRs stay Standard.
              </p>
            )}
          </>
        )}
        <p className="border-t pt-3 text-[12px] leading-5 text-grey">
          Each open PR&apos;s latest prediction against its repository&apos;s PRs of the last 90 days. A PR takes its new band
          when it is next scored.
        </p>
      </div>
    </section>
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

function InfoIcon() {
  return (
    <svg viewBox="0 0 16 16" className="mt-0.5 h-4 w-4 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden>
      <circle cx="8" cy="8" r="6.25" />
      <path d="M8 7.25v4M8 5v.01" strokeLinecap="round" />
    </svg>
  );
}
