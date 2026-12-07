import Link from "next/link";
import { ChevronLeft, ChevronRight, CircleAlert, Info, LoaderCircle, type LucideIcon } from "lucide-react";
import { BASE_PATH } from "@/lib/base-path";
import { REWORK_WEIGHT } from "@/lib/explain";
import { BAND_LABEL, pct, UNRANKED_LABEL, type RankBand, type RankMode, type UnrankedReason } from "@/lib/ranking";
import type { RiffleMode } from "@/lib/settings-model";

/** Band colours mean urgency: red needs a senior reviewer, amber goes first, neutral is the rest. */
const BAND_TONE: Record<RankBand, Tone> = {
  senior_recommended: "alert",
  review_first: "warn",
  standard: "neutral",
};

// ---- Primitives. One definition per control; pages compose these and never restyle them.
// Sizes: controls are h-control (2rem) or h-control-sm (1.75rem); icons are size-3.5 beside ui/xs text,
// size-4 beside titles and in notices, size-5 in empty states; every icon is muted (text-grey) unless it is a state.

/** A tag: a small rounded rectangle on a tint of its colour. Bands, plans, health, backfill and states all use it. */
export const TAG = "inline-flex h-5 min-w-0 max-w-full items-center gap-1 whitespace-nowrap rounded-[5px] px-1.5 text-xs font-medium";

export type Tone = "accent" | "warn" | "alert" | "info" | "neutral" | "muted" | "pro" | "outline";
export const TONE: Record<Tone, string> = {
  accent: "bg-accent/15 text-accent",
  warn: "bg-warn/15 text-warn",
  alert: "bg-alert/15 text-alert",
  info: "bg-info/15 text-info",
  neutral: "bg-grey/15 text-nickel",
  muted: "bg-wash font-normal text-grey",
  pro: "bg-pro-wash text-pro",
  outline: "border border-dashed font-normal text-grey",
};

export function Tag({ tone = "neutral", title, className = "", children }: { tone?: Tone; title?: string; className?: string; children: React.ReactNode }) {
  return (
    <span title={title} className={`${TAG} ${TONE[tone]} ${className}`}>
      <span className="min-w-0 truncate">{children}</span>
    </span>
  );
}

export type ButtonVariant = "primary" | "secondary" | "ghost" | "ai";
export type ButtonSize = "sm" | "md";
const BTN_SIZE: Record<ButtonSize, string> = { sm: "h-control-sm px-2.5 text-xs", md: "h-control px-3 text-ui" };
const BTN_VARIANT: Record<ButtonVariant, string> = {
  primary: "border-ink bg-ink text-bg hover:opacity-90",
  secondary: "bg-surface text-ink hover:border-nickel hover:bg-wash",
  ghost: "border-transparent text-nickel hover:bg-wash hover:text-ink",
  ai: "border-pro/50 bg-surface text-pro hover:bg-pro-wash",
};
/** The one button style, for <button>, <a> and <Link> alike. */
export function button(variant: ButtonVariant = "secondary", size: ButtonSize = "md", extra = ""): string {
  return `inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md border font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50 ${BTN_SIZE[size]} ${BTN_VARIANT[variant]} ${extra}`;
}

/** An inline text link. */
export const LINK = "text-accent underline-offset-2 hover:underline";

/** A text field or select. */
export const FIELD_SM = "h-control-sm rounded-md border bg-bg px-2 text-xs text-ink placeholder:text-grey hover:border-nickel disabled:opacity-60";
/** A select: a field with its own chevron (the native arrow differs per browser). */
export const SELECT =
  "h-control appearance-none truncate rounded-md border bg-bg bg-[length:14px] bg-[position:right_0.5rem_center] bg-no-repeat pl-2.5 pr-8 text-ui text-ink hover:border-nickel disabled:opacity-60 [background-image:var(--rf-chevron)]";
export const FIELD = "h-control rounded-md border bg-bg px-2.5 text-ui text-ink placeholder:text-grey hover:border-nickel disabled:opacity-60";

/** A segmented control: a recessed track whose chosen item is raised (aria-pressed, or aria-current on links). */
/**
 * A segmented control: a track the height of every other control (h-control), holding h-6 segments; the chosen
 * one (aria-pressed, or aria-current on links) is washed with an inset ring. Add "inline-flex" for a row of
 * segments sized to their labels, or "grid grid-cols-N" for equal cells.
 */
export { Stepper, STEPPER_W } from "./stepper";

export const SEGMENTED = "h-control items-center gap-0.5 rounded-md border bg-bg p-[3px]";
export const SEGMENT =
  "inline-flex h-6 items-center justify-center gap-1.5 whitespace-nowrap rounded-[5px] px-2.5 text-xs leading-none font-medium text-nickel transition-colors hover:bg-wash hover:text-ink aria-pressed:bg-wash aria-pressed:text-ink aria-pressed:shadow-[inset_0_0_0_1px_var(--color-stroke)] aria-[current=true]:bg-wash aria-[current=true]:text-ink aria-[current=true]:shadow-[inset_0_0_0_1px_var(--color-stroke)]";

/**
 * A hover/focus card (CSS-only, see .pop in globals.css): solid, bordered, above everything, sized to its
 * content. Add a side: "left-1/2 -translate-x-1/2" (centred), "left-0" or "right-0".
 */
export const TOOLTIP =
  "pop-body shadow-pop absolute top-full z-50 mt-2 w-max min-w-[13rem] max-w-[min(20rem,calc(100vw-2rem))] rounded-md border bg-surface p-3 text-left text-xs font-normal leading-5 text-nickel";

/** A row of a dropdown menu. */
export const MENU_ITEM = "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-ui text-nickel hover:bg-wash hover:text-ink";

export const BAND_HINT: Record<RankBand, string> = {
  senior_recommended: "The top share of this repository's recent ranks (set in Settings): worth a senior reviewer's eyes first",
  review_first: "The next share of this repository's recent ranks (set in Settings): review before the rest",
  standard: "The rest of the queue (or too few PRs in the repository to compare yet)",
};

export function Band({ band }: { band: RankBand | null }) {
  if (!band) return <span className="text-grey">–</span>;
  return (
    <Tag tone={BAND_TONE[band]} title={BAND_HINT[band]}>
      {BAND_LABEL[band]}
    </Tag>
  );
}

export function Unranked({ reason }: { reason: UnrankedReason | null }) {
  return (
    <Tag tone="muted">{reason ? UNRANKED_LABEL[reason] : "Not ranked"}</Tag>
  );
}

/** A probability as a number and a thin bar; the bar is decoration, the number is the value. */
export function Prob({ p, tone = "ink" }: { p: number | null; tone?: "ink" | "accent" | "grey" }) {
  const fill = tone === "accent" ? "bg-clean" : tone === "grey" ? "bg-nowhere" : "bg-rework";
  return (
    <span className="inline-flex items-center gap-2">
      <span className="tabular w-9 text-right">{pct(p)}</span>
      <span className="hidden h-1 w-12 rounded-full bg-wash md:inline-block" aria-hidden>
        {p !== null && <span className={`block h-1 rounded-full ${fill}`} style={{ width: `${Math.round(p * 100)}%` }} />}
      </span>
    </span>
  );
}

/**
 * The three outcome probabilities as one stacked bar (clean, rework, nowhere). The numbers are in
 * the accessible label and the hover card; the bar is the glance.
 */
export function OutcomeBar({
  clean,
  rework,
  nowhere,
  className = "w-28",
  align = "center",
}: {
  clean: number | null;
  rework: number | null;
  nowhere: number | null;
  className?: string;
  /** Where the hover card hangs: centred under the bar, or flush with its right end (at a panel's edge). */
  align?: "center" | "end";
}) {
  if (clean === null || rework === null || nowhere === null) return <span className="text-grey">–</span>;
  const label = `Lands clean ${pct(clean)}, after rework ${pct(rework)}, goes nowhere ${pct(nowhere)}`;
  const sum = clean + rework + nowhere || 1;
  return (
    <span className="pop inline-flex py-1" tabIndex={0} aria-label={label}>
      <span className={`flex h-2 gap-px overflow-hidden rounded-full bg-wash ${className}`} aria-hidden>
        <span className="bg-clean" style={{ width: `${(clean / sum) * 100}%` }} />
        <span className="bg-rework" style={{ width: `${(rework / sum) * 100}%` }} />
        <span className="bg-nowhere" style={{ width: `${(nowhere / sum) * 100}%` }} />
      </span>
      <span role="tooltip" className={`${TOOLTIP} ${align === "end" ? "right-0" : "left-1/2 -translate-x-1/2"}`}>
        <Legend clean={clean} rework={rework} nowhere={nowhere} />
      </span>
    </span>
  );
}

export function Legend({ clean, rework, nowhere }: { clean: number; rework: number; nowhere: number }) {
  const row = (dot: string, label: string, p: number) => (
    <>
      <span className="flex items-center gap-2 whitespace-nowrap text-nickel">
        <span className={`size-2 shrink-0 rounded-sm ${dot}`} aria-hidden />
        {label}
      </span>
      <span className="tabular text-right font-medium text-ink">{pct(p)}</span>
    </>
  );
  return (
    <span className="grid grid-cols-[1fr_auto] items-center gap-x-6 gap-y-1">
      {row("bg-clean", "Lands clean", clean)}
      {row("bg-rework", "Lands after rework", rework)}
      {row("bg-nowhere", "Goes nowhere", nowhere)}
    </span>
  );
}

/**
 * The rank score as a chip; hovering or focusing it shows how the number was made from the
 * probabilities (the scorer's rule for the score's ranking mode, lib/explain.ts).
 */
export function ScoreChip({
  score,
  clean,
  rework,
  mode = "merge_first",
  size = "sm",
}: {
  score: number | null;
  clean: number | null;
  rework: number | null;
  mode?: RankMode | null;
  size?: "sm" | "lg";
}) {
  if (score === null) return <span className="text-grey">–</span>;
  const big = size === "lg";
  return (
    <span className="pop inline-flex" tabIndex={0} aria-label={`Rank ${score.toFixed(2)}`}>
      <span
        className={`tabular inline-flex items-center rounded-md font-semibold ${big ? "brand-ring px-2.5 py-1 text-xl" : "h-6 border bg-surface px-1.5 text-ui"}`}
      >
        {score.toFixed(2)}
      </span>
      {clean !== null && rework !== null && (
        <span role="tooltip" className={`${TOOLTIP} w-64 ${big ? "left-0" : "right-0"}`}>
          <span className="block font-medium text-ink">How this rank was computed</span>
          {mode === "risk_first" ? (
            <>
              <span className="mt-1.5 block font-mono text-xs text-nickel">
                p(merged) × p(breaks | merged)
                <br />= {Math.min(1, clean + rework).toFixed(2)} × {(clean + rework > 0 ? score / Math.min(1, clean + rework) : 0).toFixed(2)}
                <br />= <span className="font-semibold text-ink">{score.toFixed(2)}</span>
              </span>
              <span className="mt-1.5 block text-grey">
                Higher means likely to merge and then break something, so it is reviewed sooner.
              </span>
            </>
          ) : (
            <>
              <span className="mt-1.5 block font-mono text-xs text-nickel">
                p(clean) + {REWORK_WEIGHT} × p(rework)
                <br />= {clean.toFixed(2)} + {REWORK_WEIGHT} × {rework.toFixed(2)}
                <br />= <span className="font-semibold text-ink">{score.toFixed(2)}</span>
              </span>
              <span className="mt-1.5 block text-grey">
                Higher means likely to land, so it is reviewed sooner. Open the PR for the band and model.
              </span>
            </>
          )}
        </span>
      )}
    </span>
  );
}

export function Notice({
  title,
  children,
  tone = "neutral",
}: {
  title: string;
  children?: React.ReactNode;
  tone?: "neutral" | "progress" | "alert";
}) {
  const edge = tone === "alert" ? "border-alert/40" : "";
  const [Icon, color] =
    tone === "progress" ? [LoaderCircle, "text-accent motion-safe:animate-spin [animation-duration:2.4s]"] : tone === "alert" ? [CircleAlert, "text-alert"] : [Info, "text-grey"];
  return (
    <section className={`flex gap-3 rounded-lg border bg-surface px-5 py-4 ${edge}`}>
      <Icon className={`mt-0.5 size-4 ${color}`} aria-hidden />
      <div className="min-w-0">
        <h2 className="text-title font-semibold">{title}</h2>
        {children && <div className="mt-1.5 space-y-3 text-sm leading-6 text-nickel">{children}</div>}
      </div>
    </section>
  );
}

/** What the account's mode means on the queue and PR pages; nothing when active. settingsHref: the Settings page. */
export const MODE_NOTICE: Record<Exclude<RiffleMode, "active">, { title: string; body: string; tag: string }> = {
  shadow: {
    title: "Shadow mode: nothing is posted to GitHub",
    body: "Riffle scores, ranks and learns from every pull request as usual and shows it all here, but posts no check run or comment on GitHub.",
    tag: "Shadow: not posted to GitHub",
  },
  off: {
    title: "Riffle is off for this account",
    body: "New pull requests are listed unranked and nothing is posted to GitHub. Earlier ranks stay as they were.",
    tag: "Riffle is off",
  },
};

export function ModeNotice({ mode, settingsHref }: { mode: RiffleMode; settingsHref?: string }) {
  if (mode === "active") return null;
  const n = MODE_NOTICE[mode];
  return (
    <Notice title={n.title} tone={mode === "off" ? "neutral" : "progress"}>
      <p>{n.body}</p>
      {settingsHref && <ButtonLink href={settingsHref}>Change in Settings</ButtonLink>}
    </Notice>
  );
}

/** The same, as a tag for a header. */
export function ModeTag({ mode }: { mode: RiffleMode }) {
  if (mode === "active") return null;
  const n = MODE_NOTICE[mode];
  return (
    <span title={n.title} className={`${TAG} ${mode === "off" ? "bg-wash text-nickel" : "bg-accent-wash text-accent"}`}>
      {n.tag}
    </span>
  );
}

export function When({ at, now = new Date() }: { at: Date; now?: Date }) {
  return (
    <time dateTime={at.toISOString()} title={at.toISOString().replace("T", " ").slice(0, 19) + " UTC"}>
      {ago(at, now)}
    </time>
  );
}

export function ago(at: Date, now: Date): string {
  const s = Math.max(0, Math.round((now.getTime() - at.getTime()) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

/** A link that looks like a button; a plain <a> because it may leave the app (GitHub, auth routes). */
export function ButtonLink({ href, children, primary }: { href: string; children: React.ReactNode; primary?: boolean }) {
  return (
    <a href={href} className={button(primary ? "primary" : "secondary")}>
      {children}
    </a>
  );
}

/** The site art an account shows when GitHub gives it no avatar; the same account always gets the same piece. */
const AVATAR_ART: Art[] = ["streak-indigo", "streak-violet", "streak-teal", "streak-green", "rays-purple"];
export function artFor(key: string): string {
  let h = 0;
  for (const c of key) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return `${BASE_PATH}/art/${AVATAR_ART[h % AVATAR_ART.length]}.webp`;
}

/** An account's avatar: GitHub's picture, else (with artKey) a piece of the site art, else a blank disc. */
export function AccountAvatar({ src, artKey, size = 20 }: { src?: string | null; artKey: string; size?: number }) {
  return (
    // eslint-disable-next-line @next/next/no-img-element -- a small avatar; no optimisation needed
    <img
      src={src || artFor(artKey)}
      alt=""
      width={size}
      height={size}
      className="shrink-0 rounded-full bg-wash object-cover"
      style={{ width: size, height: size }}
    />
  );
}

export function Avatar({ src, alt = "", size = 20 }: { src?: string | null; alt?: string; size?: number }) {
  return src ? (
    // eslint-disable-next-line @next/next/no-img-element -- a small avatar from GitHub; no optimisation needed
    <img src={src} alt={alt} width={size} height={size} className="shrink-0 rounded-full bg-wash" style={{ width: size, height: size }} />
  ) : (
    <span className="inline-block shrink-0 rounded-full bg-wash" style={{ width: size, height: size }} aria-hidden />
  );
}

/** +12 −3, GitHub's colours. */
export function LineDelta({ add, del }: { add: number; del: number }) {
  return (
    <span className="tabular inline-flex flex-wrap justify-end gap-x-1.5 font-mono text-xs">
      <span className="text-add">+{add.toLocaleString("en")}</span>
      <span className="text-del">−{del.toLocaleString("en")}</span>
    </span>
  );
}

export function Card({
  title,
  icon: Icon,
  aside,
  children,
  id,
  className = "",
}: {
  title?: React.ReactNode;
  /** A muted icon before the title, where it helps scanning the page. */
  icon?: LucideIcon;
  aside?: React.ReactNode;
  children: React.ReactNode;
  id?: string;
  className?: string;
}) {
  return (
    <section aria-labelledby={id} className={`rounded-lg border bg-surface ${className}`}>
      {title && (
        <header className="flex min-h-12 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b px-4 py-2.5">
          <h2 id={id} className="flex items-center gap-2 text-sm font-semibold">
            {Icon && <Icon className="size-4 text-grey" aria-hidden />}
            {title}
          </h2>
          {aside && <div className="text-ui text-grey">{aside}</div>}
        </header>
      )}
      {children}
    </section>
  );
}

export function Skeleton({ className = "", style }: { className?: string; style?: React.CSSProperties }) {
  return <span className={`skeleton block ${className}`} style={style} aria-hidden />;
}

/** A card body that stands in while a panel streams. */
export function PanelSkeleton({ rows = 4, label }: { rows?: number; label: string }) {
  return (
    <div className="space-y-3 p-4" role="status" aria-label={label}>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center gap-3">
          <Skeleton className="h-4 w-4 rounded-full" />
          <Skeleton className={`h-3.5 ${["w-2/3", "w-1/2", "w-3/5", "w-2/5"][i % 4]}`} />
        </div>
      ))}
    </div>
  );
}

/** A short empty line inside a card. */
export function Empty({ children }: { children: React.ReactNode }) {
  return <p className="px-4 py-6 text-center text-ui text-grey">{children}</p>;
}

/** A page-level empty state: a muted icon, a title, one line and an optional action. */
export function EmptyState({
  icon: Icon,
  title,
  children,
  action,
  art = false,
}: {
  icon: LucideIcon;
  title: string;
  children?: React.ReactNode;
  action?: React.ReactNode;
  /** A faint streak of the brand art behind the icon (the queue's first-run state). */
  art?: boolean;
}) {
  return (
    <div className="relative overflow-hidden rounded-lg border border-dashed bg-surface px-6 py-12 text-center">
      {art && <ArtWash src="streak-teal" className="inset-x-0 top-0 h-24 [mask-image:linear-gradient(to_bottom,black,transparent)]" />}
      <span className="relative mx-auto flex size-10 items-center justify-center rounded-full border bg-surface">
        <Icon className="size-5 text-grey" aria-hidden />
      </span>
      <p className="relative mt-3 text-title font-semibold">{title}</p>
      {children && <div className="relative mx-auto mt-1 max-w-prose text-sm text-grey">{children}</div>}
      {action && <div className="relative mt-4 flex justify-center">{action}</div>}
    </div>
  );
}

export type Art = "streak-green" | "streak-teal" | "streak-indigo" | "streak-violet" | "rays-purple";
/** A piece of the site's grainy streak art, faint and decorative; shape and fade come from className. */
export function ArtWash({ src, className = "" }: { src: Art; className?: string }) {
  return (
    <span
      aria-hidden
      className={`pointer-events-none absolute bg-cover bg-center opacity-[0.18] dark:opacity-25 ${className}`}
      style={{ backgroundImage: `url(${BASE_PATH}/art/${src}.webp)` }}
    />
  );
}

/** A 3px strip of the art: the top edge of a card or header. */
export function ArtRule({ src, className = "" }: { src: Art; className?: string }) {
  return <span aria-hidden className={`block h-[3px] bg-cover bg-center ${className}`} style={{ backgroundImage: `url(${BASE_PATH}/art/${src}.webp)` }} />;
}

/** Previous, page numbers and next. Pages are 1-based; `href(n)` builds each link. */
export function Pager({
  page,
  pages,
  from,
  to,
  total,
  href,
  noun = "pull requests",
}: {
  page: number;
  pages: number;
  from: number;
  to: number;
  total: number;
  href: (n: number) => string;
  noun?: string;
}) {
  const nums = pageList(page, pages);
  const edge = (n: number, label: string, Icon: LucideIcon, iconFirst: boolean) =>
    n < 1 || n > pages ? (
      <span aria-disabled className={button("secondary", "md", "text-grey")}>
        {iconFirst && <Icon className="size-3.5" aria-hidden />}
        {label}
        {!iconFirst && <Icon className="size-3.5" aria-hidden />}
      </span>
    ) : (
      <Link href={href(n)} rel={label === "Next" ? "next" : "prev"} className={button("secondary")}>
        {iconFirst && <Icon className="size-3.5" aria-hidden />}
        {label}
        {!iconFirst && <Icon className="size-3.5" aria-hidden />}
      </Link>
    );
  return (
    <nav aria-label="Pages" className="flex flex-wrap items-center justify-between gap-3">
      <p className="tabular text-ui text-grey" aria-live="polite">
        Showing {from}–{to} of {total} {total === 1 ? noun.replace(/s$/, "") : noun}
      </p>
      {pages > 1 && (
        <div className="flex items-center gap-1">
          {edge(page - 1, "Previous", ChevronLeft, true)}
          <span className="hidden items-center gap-1 sm:flex">
            {nums.map((n, i) =>
              n === null ? (
                <span key={`gap${i}`} className="w-6 text-center text-grey" aria-hidden>
                  …
                </span>
              ) : (
                <Link
                  key={n}
                  href={href(n)}
                  aria-current={n === page ? "page" : undefined}
                  aria-label={`Page ${n}`}
                  className={button("ghost", "md", "tabular min-w-[2rem] px-2 aria-[current=page]:border-stroke aria-[current=page]:bg-surface aria-[current=page]:text-ink")}
                >
                  {n}
                </Link>
              ),
            )}
          </span>
          {edge(page + 1, "Next", ChevronRight, false)}
        </div>
      )}
    </nav>
  );
}

/** Page numbers to show: the first, the last, and the current one with a neighbour each side; null is a gap. */
export function pageList(page: number, pages: number): (number | null)[] {
  const keep = new Set([1, pages, page - 1, page, page + 1].filter((n) => n >= 1 && n <= pages));
  const out: (number | null)[] = [];
  let last = 0;
  for (const n of [...keep].sort((a, b) => a - b)) {
    if (n - last === 2) out.push(n - 1);
    else if (n - last > 2) out.push(null);
    out.push(n);
    last = n;
  }
  return out;
}

/** Commits came after the score: the rank describes an older head. Shown only when GitHub's head is known. */
export function isStale(scoredSha: string | null | undefined, headSha: string | null | undefined): boolean {
  return !!scoredSha && !!headSha && /^[0-9a-f]{7,64}$/i.test(headSha) && scoredSha.toLowerCase() !== headSha.toLowerCase() && !/^0+$/.test(scoredSha);
}

/** A small "stale" tag with "Scored on abc1234; new commits since" on hover or focus. */
export function StaleTag({ scored, align = "left" }: { scored: string; align?: "left" | "right" }) {
  const short = scored.slice(0, 7);
  return (
    <span className="pop relative z-10 inline-flex hover:z-30 focus-within:z-30" tabIndex={0} aria-label={`Stale: scored on ${short}; new commits since`}>
      <Tag tone="warn">stale</Tag>
      <span role="tooltip" className={`${TOOLTIP} min-w-0 ${align === "right" ? "right-0" : "left-0"}`}>
        Scored on <code className="font-mono text-ink">{short}</code>; new commits since.
      </span>
    </span>
  );
}

