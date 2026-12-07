"use client";
// The Settings page's form: one <form> posting to the saveSettings Server Action, so it works before hydration.
// Controls are controlled only for the live preview, the unsaved-changes bar and "Restore defaults".
import { Check, ChevronRight, CircleAlert, FolderGit2, X } from "lucide-react";
import { BlockRow, Dot, FieldError, RadioCard, RangeSlider, Row, SearchField, Section, StatusNote, Switch, type SectionStatus } from "@/components/form";
import { button, LINK, SEGMENT, SEGMENTED, Stepper, Tag } from "@/components/ui";
import { useActionState, useEffect, useMemo, useRef, useState } from "react";
import type { SaveState } from "@/app/i/[installation]/settings/actions";
import Link from "next/link";
import { ENRICHMENT_SECTION } from "./external-enrichment";
import { MODEL_DEFAULTS, type ModelErrors, type ModelSettings } from "@/lib/model-settings";
import {
  ModelSettingsSections,
  parseModelValues,
  sameModelValues,
  toModelValues,
  type ModelValues,
} from "./model-section";
import {
  asPct,
  BOUNDS,
  COMMENT_BANDS,
  DEFAULTS,
  MODE_TEXT,
  preview,
  RANKING_MODES,
  rankedByPlan,
  RECENT_DAYS,
  DEFAULT_RIFFLE_MODE,
  RIFFLE_MODE_TEXT,
  RIFFLE_MODES,
  sameSettings,
  type CommentBand,
  type FieldErrors,
  type PreviewPr,
  type PreviewRepo,
  type PrComment,
  type RankingMode,
  type RankingSettings,
  type RiffleMode,
} from "@/lib/settings-model";

export interface PlanInfo {
  label: string;
  maxRepos: number | null;
  /** plan_entitlements.repo_model: repositories may have their own model (Pro). */
  repoModels: boolean;
}

/** The saved model settings (lib/model-status.ts); null when they could not be read, and then they are not shown. */
export interface ModelInfo {
  settings: ModelSettings;
}

interface Props {
  action: (prev: SaveState, form: FormData) => Promise<SaveState>;
  canEdit: boolean;
  initial: { settings: RankingSettings; riffleMode: RiffleMode; aiReview: boolean; prComment: PrComment };
  /** The mode saved now: switching away from it restarts the bands. */
  savedMode: RankingMode;
  repos: PreviewRepo[];
  prs: PreviewPr[];
  plan: PlanInfo;
  /** "Saved by @octocat 3 h ago" or "Riffle's defaults are in force", rendered on the server. */
  savedLabel: string;
  /** Shown above the sections when the user cannot save, rendered on the server. */
  readOnlyNote?: React.ReactNode;
  /** The Repositories page: GitHub access, model health and "Retrain now" live there. */
  reposUrl: string;
  model: ModelInfo | null;
  /** AI enrichment (#260): its own section with its own save, placed after AI review; absent when it cannot be read. */
  enrichment?: React.ReactNode;
}

interface Values {
  /** org_config mode: active, shadow or off. */
  riffleMode: RiffleMode;
  mode: RankingMode;
  senior: string; // percent, as typed
  review: string;
  minScored: string;
  aiReview: boolean;
  prComment: boolean;
  commentBands: CommentBand[];
  on: Set<number>;
  /** null: the Model section is not shown, and nothing of it is posted. */
  model: ModelValues | null;
}

const toValues = (
  s: RankingSettings,
  riffleMode: RiffleMode,
  aiReview: boolean,
  c: PrComment,
  on: Set<number>,
  model: ModelSettings | null,
): Values => ({
  riffleMode,
  mode: s.mode,
  senior: asPct(s.seniorTop),
  review: asPct(s.reviewTop),
  minScored: String(s.minScored),
  aiReview,
  prComment: c.enabled,
  commentBands: [...c.bands],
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
  if (a.riffleMode !== b.riffleMode || a.mode !== b.mode || a.senior !== b.senior || a.review !== b.review || a.minScored !== b.minScored || a.aiReview !== b.aiReview)
    return false;
  if (a.prComment !== b.prComment || a.commentBands.join() !== b.commentBands.join()) return false;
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
  if (v.prComment && v.commentBands.length === 0) e.pr_comment = "Choose at least one band, or turn comments off.";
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

const COMMENT_BAND_LABEL: Record<CommentBand, string> = {
  senior_recommended: "Senior review",
  review_first: "Review first",
  standard: "Standard",
};

const SECTIONS = [
  { id: "general", title: "General" },
  { id: "bands", title: "Bands" },
  { id: "repositories", title: "Repositories" },
  { id: "ai-review", title: "AI review" },
  { id: ENRICHMENT_SECTION.id, title: ENRICHMENT_SECTION.title },
  { id: "on-github", title: "On GitHub" },
  { id: "model", title: "Model lifecycle" },
] as const;
const IDS = SECTIONS.map((s) => s.id);
const IDS_WITHOUT_ENRICHMENT = IDS.filter((id) => id !== ENRICHMENT_SECTION.id);
/** Anchors inside the collapsed model lifecycle disclosure; following one opens it. */
const MODEL_ANCHORS = ["#model", "#retraining", "#promotion", "#drift"];
const RANKING_FIELDS = new Set(["riffle_mode", "mode", "senior_top", "review_top", "min_scored", "repos", "pr_comment"]);

/** Which section each saved value belongs to, to say "Saved" on the sections a save changed. */
const SECTION_CHANGED: Record<string, (a: Values, b: Values) => boolean> = {
  general: (a, b) => a.riffleMode !== b.riffleMode || a.mode !== b.mode,
  bands: (a, b) => a.senior !== b.senior || a.review !== b.review || a.minScored !== b.minScored,
  repositories: (a, b) => a.on.size !== b.on.size || [...a.on].some((x) => !b.on.has(x)),
  "ai-review": (a, b) => a.aiReview !== b.aiReview,
  "on-github": (a, b) => a.prComment !== b.prComment || a.commentBands.join() !== b.commentBands.join(),
  model: (a, b) => !!a.model && !!b.model && !sameModelValues(a.model, b.model),
};
/** Which section each error key belongs to; model keys are the rest. */
const SECTION_OF_ERROR: Record<string, string> = {
  riffle_mode: "general",
  mode: "general",
  senior_top: "bands",
  review_top: "bands",
  min_scored: "bands",
  repos: "repositories",
  pr_comment: "on-github",
};

export function SettingsForm(p: Props) {
  const initialOn = useMemo(() => new Set(p.repos.filter((r) => r.enabled).map((r) => r.repo_id)), [p.repos]);
  const [baseline, setBaseline] = useState<Values>(() =>
    toValues(p.initial.settings, p.initial.riffleMode, p.initial.aiReview, p.initial.prComment, initialOn, p.model?.settings ?? null),
  );
  const [v, setV] = useState<Values>(baseline);
  const [state, formAction, pending] = useActionState(p.action, INITIAL_STATE);
  const [toast, setToast] = useState<SaveState | null>(null);
  const [savedLabel, setSavedLabel] = useState(p.savedLabel);
  const [savedMode, setSavedMode] = useState(p.savedMode);
  const lastAt = useRef(0);
  /** The sections the save in flight changes, recorded at submit. */
  const submitted = useRef<string[]>([]);
  const [saved, setSaved] = useState<string[]>([]);
  const modelRef = useRef<HTMLDetailsElement>(null);

  useEffect(() => {
    if (!state.at || state.at === lastAt.current) return;
    lastAt.current = state.at;
    setToast(state);
    if (state.status === "saved") {
      setSaved(submitted.current);
      setBaseline(v);
      setSavedLabel("Saved just now");
      setSavedMode(v.mode);
    }
    // Only a new answer from the server moves the baseline; v is read as it was when it came.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);

  // "Saved" fades after a while, or as soon as that section changes again.
  useEffect(() => {
    if (!saved.length) return;
    const t = setTimeout(() => setSaved([]), 8000);
    return () => clearTimeout(t);
  }, [saved]);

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
      riffleMode: DEFAULT_RIFFLE_MODE,
      mode: DEFAULTS.mode,
      senior: asPct(DEFAULTS.seniorTop),
      review: asPct(DEFAULTS.reviewTop),
      minScored: String(DEFAULTS.minScored),
      model: x.model ? toModelValues(MODEL_DEFAULTS) : null,
    }));
  const atDefaults =
    settings !== null &&
    v.riffleMode === DEFAULT_RIFFLE_MODE &&
    sameSettings(settings, DEFAULTS) &&
    (!v.model || sameModelValues(v.model, toModelValues(MODEL_DEFAULTS)));
  const setModel = <K extends keyof ModelValues>(k: K, val: ModelValues[K]) =>
    setV((x) => (x.model ? { ...x, model: { ...x.model, [k]: val } } : x));
  const active = useScrollSpy(p.enrichment ? IDS : IDS_WITHOUT_ENRICHMENT);
  const modelError = Object.keys(errors).some((k) => !RANKING_FIELDS.has(k));
  // After a refused save: the sections the server's errors belong to (until the values change).
  const serverErrors = state.status === "error" && !dirty ? Object.keys(state.errors ?? {}) : [];
  const errorSections = new Set(serverErrors.map((k) => SECTION_OF_ERROR[k] ?? (RANKING_FIELDS.has(k) ? "" : "model")));
  const statusOf = (id: string): SectionStatus =>
    errorSections.has(id)
      ? "error"
      : saved.includes(id) && !SECTION_CHANGED[id]?.(v, baseline)
        ? "saved"
        : null;

  // Keep the disclosure open while it holds an error, and when a link points into it.
  useEffect(() => {
    if (modelError && modelRef.current) modelRef.current.open = true;
  }, [modelError]);
  useEffect(() => {
    const openFromHash = () => {
      if (!MODEL_ANCHORS.includes(window.location.hash) || !modelRef.current) return;
      modelRef.current.open = true;
      document.querySelector(window.location.hash)?.scrollIntoView();
    };
    openFromHash();
    window.addEventListener("hashchange", openFromHash);
    return () => window.removeEventListener("hashchange", openFromHash);
  }, []);

  const rankedCount = rankedByPlan(p.repos, v.on, p.plan.maxRepos).size;
  const onCount = p.repos.filter((r) => v.on.has(r.repo_id)).length;

  return (
    <>
      <header className="mb-8">
        <h1 className="text-2xl font-semibold tracking-tight">Settings</h1>
        <p className="mt-1.5 text-ui text-grey">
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
        <nav aria-label="Settings sections" className="-mx-1 overflow-x-auto lg:sticky lg:top-20 lg:mx-0 lg:overflow-visible">
          <ul className="flex gap-1 px-1 lg:flex-col lg:px-0">
            {SECTIONS.filter((s) => p.enrichment || s.id !== ENRICHMENT_SECTION.id).map((s) => (
              <li key={s.id}>
                <a
                  href={`#${s.id}`}
                  onClick={s.id === "model" ? () => modelRef.current && (modelRef.current.open = true) : undefined}
                  aria-current={active === s.id ? "location" : undefined}
                  className={`flex h-control items-center whitespace-nowrap rounded-md px-2.5 text-ui transition-colors ${active === s.id ? "bg-wash font-medium text-ink" : "text-grey hover:bg-wash hover:text-ink"}`}
                >
                  {s.title}
                </a>
              </li>
            ))}
          </ul>
        </nav>

        <form
          action={formAction}
          onSubmit={() => {
            submitted.current = Object.keys(SECTION_CHANGED).filter((id) => SECTION_CHANGED[id](v, baseline));
          }}
          className="min-w-0 space-y-10"
          noValidate
        >
          {p.readOnlyNote}
          <fieldset disabled={!p.canEdit || pending} className="grid min-w-0 items-start gap-10">
            <legend className="sr-only">Settings</legend>

            {/* General */}
            <Section
              id="general"
              status={statusOf("general")}
              title="General"
              description="What Riffle does on GitHub, and how it orders each repository's open pull requests."
            >
              <BlockRow
                id="riffle_mode"
                label="Mode"
                help="What Riffle does on GitHub. The model and its scores are the same in every mode."
                error={errors.riffle_mode}
              >
                <div
                  role="radiogroup"
                  aria-labelledby="riffle_mode-label"
                  aria-describedby={errors.riffle_mode ? "riffle_mode-error" : undefined}
                  className="grid gap-2 sm:grid-cols-3"
                >
                  {RIFFLE_MODES.map((m) => (
                    <RadioCard
                      key={m}
                      name="riffle_mode"
                      value={m}
                      checked={v.riffleMode === m}
                      onChange={() => set("riffleMode", m)}
                      title={RIFFLE_MODE_TEXT[m].title}
                      tag={m === DEFAULT_RIFFLE_MODE ? "Default" : undefined}
                      line={RIFFLE_MODE_TEXT[m].line}
                    />
                  ))}
                </div>
                {v.riffleMode !== baseline.riffleMode && v.riffleMode !== "active" && (
                  <p className="mt-3 text-ui leading-5 text-warn" role="status">
                    {v.riffleMode === "shadow"
                      ? "From the next score, no check run or comment is posted. Ones already on GitHub stay as they are."
                      : "From the next score, pull requests are listed unranked and nothing is posted to GitHub."}
                  </p>
                )}
              </BlockRow>
              <BlockRow id="mode" label="Ranking order" help="Which PRs rise to the top of the queue.">
                <div role="radiogroup" aria-labelledby="mode-label" className="grid gap-2 sm:grid-cols-2">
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
                  <p className="mt-3 text-ui leading-5 text-warn" role="status">
                    Switching restarts the bands: each repo needs {lastGood.current.minScored} PRs scored in the new order first.
                  </p>
                )}
                <details className="group mt-3">
                  <summary className="inline-flex cursor-pointer select-none items-center gap-1 text-ui text-grey hover:text-ink">
                    <Chevron />
                    How it&apos;s computed
                  </summary>
                  <dl className="mt-2 space-y-1.5 rounded-md bg-wash px-3 py-2.5 text-xs leading-5">
                    {RANKING_MODES.map((m) => (
                      <div key={m} className="flex flex-col gap-x-3 sm:flex-row">
                        <dt className="shrink-0 text-grey sm:w-36">{MODE_TEXT[m].title}</dt>
                        <dd className="font-mono text-xs text-nickel">{MODE_TEXT[m].formula}</dd>
                      </div>
                    ))}
                    <p className="pt-1 text-grey">Only the order changes. The model and its predictions are the same either way.</p>
                  </dl>
                </details>
              </BlockRow>
            </Section>

            {/* Bands */}
            <Section id="bands" status={statusOf("bands")} title="Bands" description={`Each PR is placed among its repo's PRs scored in the last ${RECENT_DAYS} days.`}>
              <Row
                label={<BandLabel dot="bg-alert">Senior review</BandLabel>}
                htmlFor="senior_top_pct"
                help={`Top share of PRs, worth a senior reviewer first. Default ${asPct(DEFAULTS.seniorTop)}%.`}
                error={errors.senior_top}
                slider={<RangeSlider value={v.senior} onChange={(x) => set("senior", x)} min={0} max={50} step={0.5} />}
              >
                <Stepper id="senior_top_pct" value={v.senior} onChange={(x) => set("senior", x)} min={0} max={100} step={0.5} unit="%" error={errors.senior_top} decimal />
              </Row>
              <Row
                label={<BandLabel dot="bg-warn">Review first</BandLabel>}
                htmlFor="review_top_pct"
                help={`Top share reviewed before the rest, senior included. Default ${asPct(DEFAULTS.reviewTop)}%.`}
                error={errors.review_top}
                slider={<RangeSlider value={v.review} onChange={(x) => set("review", x)} min={0} max={50} step={0.5} />}
              >
                <Stepper id="review_top_pct" value={v.review} onChange={(x) => set("review", x)} min={0} max={100} step={0.5} unit="%" error={errors.review_top} decimal />
              </Row>
              <Row
                label="Minimum scored PRs"
                htmlFor="min_scored"
                help={`A repo's PRs stay Standard until it has this many. Default ${DEFAULTS.minScored}.`}
                error={errors.min_scored}
              >
                <Stepper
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
            <div className="min-w-0">
              <ReposSection status={statusOf("repositories")} repos={p.repos} on={v.on} setOn={(on) => set("on", on)} plan={p.plan} error={errors.repos} reposUrl={p.reposUrl} />
            </div>

            {/* AI review */}
            <Section id="ai-review" status={statusOf("ai-review")} title="AI review" description="An optional written summary on PR pages. The ranking never uses it.">
              <Row label="Ask AI button on PR pages" htmlFor="ai_review" help="Off by default. An explanation is generated only when someone clicks; free test models may log prompts.">
                <Switch id="ai_review" name="ai_review" checked={v.aiReview} onChange={(x) => set("aiReview", x)} describedBy="ai_review-hint" />
              </Row>
            </Section>
            {p.enrichment}

            {/* On GitHub */}
            <Section id="on-github" status={statusOf("on-github")} title="On GitHub" description="The Riffle check run is posted, always neutral, unless the mode is Shadow or Off. The comment is optional.">
              <input type="hidden" name="pr_comment_shown" value="1" />
              <Row
                label="Comment on pull requests"
                htmlFor="pr_comment"
                help="Off by default. One comment per PR with its band and a link here, edited in place. Never the score or the reasons."
                error={errors.pr_comment}
              >
                <Switch id="pr_comment" name="pr_comment" checked={v.prComment} onChange={(x) => set("prComment", x)} describedBy="pr_comment-hint" />
              </Row>
              {/* Not disabled when off: disabled boxes are not posted, and the bands would be lost. */}
              <fieldset className={`px-4 py-3.5 sm:px-5 ${v.prComment ? "" : "opacity-50"}`}>
                <legend className="sr-only">Bands that get a comment</legend>
                <p className="text-sm font-medium" aria-hidden>
                  Bands that get a comment
                </p>
                <div className="mt-2 flex flex-wrap gap-x-5 gap-y-2">
                  {COMMENT_BANDS.map((b) => (
                    <label key={b} className="flex items-center gap-2 text-ui">
                      <input
                        type="checkbox"
                        name="pr_comment_band"
                        value={b}
                        checked={v.commentBands.includes(b)}
                        onChange={(e) =>
                          set(
                            "commentBands",
                            COMMENT_BANDS.filter((x) => (x === b ? e.target.checked : v.commentBands.includes(x))),
                          )
                        }
                        className="size-3.5 accent-[var(--color-accent)]"
                      />
                      {COMMENT_BAND_LABEL[b]}
                    </label>
                  ))}
                </div>
              </fieldset>
            </Section>

            {/* Model lifecycle: expert thresholds, collapsed. Its fields post even while closed. */}
            <details ref={modelRef} id="model" className="group min-w-0 scroll-mt-8">
              <summary className="flex cursor-pointer select-none items-center gap-2 rounded-md text-title font-semibold">
                <Chevron />
                Advanced: model lifecycle
                {modelError ? <Tag tone="alert">has errors</Tag> : <StatusNote status={statusOf("model")} />}
              </summary>
              <p className="mt-1 text-ui text-grey">
                Retraining, promotion, rollback and drift. Each repo&apos;s model and its health are on the{" "}
                <Link href={p.reposUrl} className={LINK}>
                  Repositories page
                </Link>
                .
              </p>
              <div className="mt-6 space-y-10">
                {p.model && v.model ? (
                  <ModelSettingsSections v={v.model} set={setModel} errors={errors} repoModels={p.plan.repoModels} />
                ) : (
                  <p className="text-ui text-grey">
                    The model settings could not be loaded, so they are hidden and kept as they are. Try again in a minute.
                  </p>
                )}
              </div>
            </details>
          </fieldset>

          {p.canEdit && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-4 text-ui text-grey">
              <span>{savedLabel}</span>
              <button
                type="button"
                onClick={restoreDefaults}
                disabled={pending || atDefaults}
                title="Ranking, bands and model settings back to Riffle's defaults (not saved until you save)"
                className={button("ghost", "sm")}
              >
                Restore defaults
              </button>
            </div>
          )}

          {p.canEdit && (dirty || pending) && (
            <div className="toast-in shadow-pop sticky bottom-4 z-20 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border bg-raised/95 px-4 py-2.5 backdrop-blur supports-[backdrop-filter]:bg-raised/85">
              <p className="mr-auto flex items-center gap-2 text-ui text-nickel" aria-live="polite">
                <span className="h-2 w-2 shrink-0 rounded-full bg-warn" aria-hidden />
                {pending ? "Saving changes" : valid ? "Unsaved changes" : "Fix the highlighted values to save"}
              </p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setV(baseline)}
                  disabled={pending}
                  className={button("secondary")}
                >
                  Discard
                </button>
                <button
                  type="submit"
                  disabled={!dirty || !valid || pending}
                  className={button("primary", "md", "min-w-[8.5em]")}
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

function BandLabel({ dot, children }: { dot: string; children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center gap-2">
      <span className={`h-2 w-2 rounded-full ${dot}`} aria-hidden />
      {children}
    </span>
  );
}

/** The bands these settings would give the open PRs now, as one line. */
function BandsPreview({ pv, minScored, changed }: { pv: ReturnType<typeof preview>; minScored: number; changed: boolean }) {
  const { counts, open } = pv;
  const unranked = counts.repo_disabled + counts.plan_limit;
  return (
    <div className="rounded-b-lg bg-wash/60 px-4 py-3 text-ui leading-5 sm:px-5" aria-live="polite">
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

function ReposSection({
  status,
  repos,
  on,
  setOn,
  plan,
  error,
  reposUrl,
}: {
  status: SectionStatus;
  repos: PreviewRepo[];
  on: Set<number>;
  setOn: (on: Set<number>) => void;
  plan: PlanInfo;
  error?: string;
  reposUrl: string;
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
      status={status}
      title="Repositories"
      description="A repo turned off is still listed in the queue, without a rank or band."
      aside={
        <Link href={reposUrl} className={button("ghost", "sm", "-mb-1")}>
          <FolderGit2 className="size-3.5" aria-hidden />
          Repositories page
        </Link>
      }
    >
      {repos.length === 0 ? (
        <p className="px-4 py-8 text-center text-ui text-grey">No repositories yet. Choose them on GitHub; they appear here within a minute.</p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 px-3 py-2.5 sm:px-4">
            <SearchField
              className="flex-1 basis-48"
              value={q}
              onChange={setQ}
              onClear={() => setQ("")}
              placeholder={`Search ${repos.length} ${repos.length === 1 ? "repo" : "repos"}`}
              label="Search repositories"
            />
            <span className="tabular text-xs text-grey" aria-live="polite">
              {onCount} of {repos.length} on
            </span>
            <span className={`${SEGMENTED} inline-flex`} role="group" aria-label="Turn many on or off">
              <button type="button" onClick={() => all(true)} className={SEGMENT}>
                {needle ? "Shown on" : "All on"}
              </button>
              <button type="button" onClick={() => all(false)} className={SEGMENT}>
                {needle ? "Shown off" : "All off"}
              </button>
            </span>
          </div>
          <div className="max-h-[24rem] overflow-y-auto overscroll-contain">
            <ul className="divide-y">
              {repos.map((r) => {
                const isOn = on.has(r.repo_id);
                const inPlan = ranked.has(r.full_name.toLowerCase());
                return (
                  <li key={r.repo_id} hidden={!visible(r)} className="flex items-center gap-3 px-3 py-2.5 transition-colors hover:bg-wash/60 sm:px-4">
                    <input type="hidden" name="repo_shown" value={r.repo_id} />
                    <label htmlFor={`repo-${r.repo_id}`} className={`min-w-0 flex-1 cursor-pointer truncate font-mono text-ui ${isOn ? "text-ink" : "text-grey"}`}>
                      {r.full_name}
                    </label>
                    {isOn && plan.maxRepos !== null && (
                      <Tag
                        tone={inPlan ? "accent" : "muted"}
                        title={inPlan ? undefined : `The ${plan.label} plan ranks ${plan.maxRepos} repos: those ranked first, then the earliest added.`}
                      >
                        {inPlan ? "ranked" : `outside ${plan.label}'s ${plan.maxRepos}`}
                      </Tag>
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
              {shown.length === 0 && <li className="px-4 py-6 text-center text-ui text-grey">No repository matches &ldquo;{q}&rdquo;.</li>}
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
          className={`toast-in shadow-pop pointer-events-auto flex w-full max-w-sm items-start gap-3 rounded-lg border bg-raised px-4 py-3 text-sm ${toast.status === "error" ? "border-alert/40" : ""}`}
        >
          {toast.status === "error" ? (
            <CircleAlert className="mt-0.5 size-4 text-alert" aria-hidden />
          ) : (
            <Check className="mt-0.5 size-4 text-accent" aria-hidden />
          )}
          <p className="min-w-0 flex-1 leading-5 text-ink">{toast.message}</p>
          <button type="button" onClick={onClose} className="-m-1 flex size-6 items-center justify-center rounded text-grey hover:bg-wash hover:text-ink" aria-label="Dismiss">
            <X className="size-3.5" aria-hidden />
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
    <ChevronRight className="size-3.5 transition-transform group-open:rotate-90 motion-reduce:transition-none" aria-hidden />
  );
}
