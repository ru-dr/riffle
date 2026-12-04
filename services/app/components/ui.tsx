import { REWORK_WEIGHT } from "@/lib/explain";
import { BAND_LABEL, pct, UNRANKED_LABEL, type RankBand, type RankMode, type UnrankedReason } from "@/lib/ranking";

/** Band colours mean urgency: red needs a senior reviewer, amber goes first, neutral is the rest. */
const BAND_STYLE: Record<RankBand, { pill: string; dot: string }> = {
  senior_recommended: { pill: "border-alert/30 bg-alert-wash text-alert", dot: "bg-alert" },
  review_first: { pill: "border-warn/30 bg-warn-wash text-warn", dot: "bg-warn" },
  standard: { pill: "border-stroke bg-wash text-nickel", dot: "bg-grey" },
};

export const BAND_HINT: Record<RankBand, string> = {
  senior_recommended: "The top share of this repository's recent ranks (set in Settings): worth a senior reviewer's eyes first",
  review_first: "The next share of this repository's recent ranks (set in Settings): review before the rest",
  standard: "The rest of the queue (or too few PRs in the repository to compare yet)",
};

export function Band({ band }: { band: RankBand | null }) {
  if (!band) return <span className="text-grey">–</span>;
  const s = BAND_STYLE[band];
  return (
    <span
      title={BAND_HINT[band]}
      className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 text-[12px] font-medium ${s.pill}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${s.dot}`} aria-hidden />
      {BAND_LABEL[band]}
    </span>
  );
}

export function Unranked({ reason }: { reason: UnrankedReason | null }) {
  return (
    <span className="inline-flex items-center whitespace-nowrap rounded-full border border-dashed px-2 py-0.5 text-[12px] text-nickel">
      {reason ? UNRANKED_LABEL[reason] : "Not ranked"}
    </span>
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
    <span className="pop inline-flex" tabIndex={0} aria-label={label}>
      <span className={`flex h-2 overflow-hidden rounded-full bg-wash ${className}`} aria-hidden>
        <span className="bg-clean" style={{ width: `${(clean / sum) * 100}%` }} />
        <span className="bg-rework" style={{ width: `${(rework / sum) * 100}%` }} />
        <span className="bg-nowhere" style={{ width: `${(nowhere / sum) * 100}%` }} />
      </span>
      <span
        role="tooltip"
        className={`pop-body shadow-pop absolute top-full z-20 mt-2 w-52 rounded-md border bg-raised p-3 text-[12px] ${align === "end" ? "right-0" : "left-1/2 -translate-x-1/2"}`}
      >
        <Legend clean={clean} rework={rework} nowhere={nowhere} />
      </span>
    </span>
  );
}

export function Legend({ clean, rework, nowhere }: { clean: number; rework: number; nowhere: number }) {
  const row = (dot: string, label: string, p: number) => (
    <span className="flex items-center justify-between gap-3">
      <span className="flex items-center gap-1.5 text-nickel">
        <span className={`h-2 w-2 rounded-sm ${dot}`} aria-hidden />
        {label}
      </span>
      <span className="tabular font-medium">{pct(p)}</span>
    </span>
  );
  return (
    <span className="flex flex-col gap-1">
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
    <span className="pop inline-flex" tabIndex={0} aria-label={`Rank score ${score.toFixed(2)}`}>
      <span
        className={`tabular inline-flex items-center rounded-md font-semibold ${big ? "brand-ring px-2.5 py-1 text-xl" : "border bg-surface px-1.5 py-0.5 text-[13px]"}`}
      >
        {score.toFixed(2)}
      </span>
      {clean !== null && rework !== null && (
        <span
          role="tooltip"
          className={`pop-body shadow-pop absolute ${big ? "left-0" : "right-0"} top-full z-30 mt-2 w-64 rounded-md border bg-raised p-3 text-left text-[12px] font-normal leading-5`}
        >
          <span className="block font-medium text-ink">How this rank was computed</span>
          {mode === "risk_first" ? (
            <>
              <span className="mt-1.5 block font-mono text-[11.5px] text-nickel">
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
              <span className="mt-1.5 block font-mono text-[11.5px] text-nickel">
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
  const bar = tone === "progress" ? "border-l-accent" : tone === "alert" ? "border-l-alert" : "border-l-nickel";
  return (
    <section className={`rounded-md border border-l-2 bg-surface px-5 py-4 ${bar}`}>
      <h2 className="text-[15px] font-semibold">{title}</h2>
      {children && <div className="mt-1.5 space-y-2 text-sm leading-6 text-nickel">{children}</div>}
    </section>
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

export function ButtonLink({ href, children, primary }: { href: string; children: React.ReactNode; primary?: boolean }) {
  return (
    <a
      href={href}
      className={
        primary
          ? "inline-flex items-center rounded-md border border-ink bg-ink px-3.5 py-2 text-sm font-medium text-bg hover:opacity-90"
          : "inline-flex items-center rounded-md border bg-surface px-3.5 py-2 text-sm font-medium text-ink hover:border-nickel"
      }
    >
      {children}
    </a>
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
    <span className="tabular inline-flex gap-1.5 font-mono text-[12px]">
      <span className="text-add">+{add.toLocaleString("en")}</span>
      <span className="text-del">−{del.toLocaleString("en")}</span>
    </span>
  );
}

export function Card({
  title,
  aside,
  children,
  id,
  className = "",
}: {
  title?: React.ReactNode;
  aside?: React.ReactNode;
  children: React.ReactNode;
  id?: string;
  className?: string;
}) {
  return (
    <section aria-labelledby={id} className={`rounded-lg border bg-surface ${className}`}>
      {title && (
        <header className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
          <h2 id={id} className="text-[14px] font-semibold">
            {title}
          </h2>
          {aside && <div className="text-[13px] text-grey">{aside}</div>}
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

export function Empty({ children }: { children: React.ReactNode }) {
  return <p className="px-4 py-6 text-center text-sm text-grey">{children}</p>;
}
