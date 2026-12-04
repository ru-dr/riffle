import { BAND_LABEL, pct, UNRANKED_LABEL, type RankBand, type UnrankedReason } from "@/lib/ranking";

const BAND_STYLE: Record<RankBand, string> = {
  senior_recommended: "border-alert/30 bg-alert-wash text-alert",
  review_first: "border-warn/30 bg-warn-wash text-warn",
  standard: "border-stroke bg-wash text-nickel",
};

export function Band({ band }: { band: RankBand | null }) {
  if (!band) return <span className="text-grey">–</span>;
  return (
    <span
      className={`inline-flex items-center whitespace-nowrap rounded-sm border px-1.5 py-0.5 text-[12px] font-medium ${BAND_STYLE[band]}`}
    >
      {BAND_LABEL[band]}
    </span>
  );
}

export function Unranked({ reason }: { reason: UnrankedReason | null }) {
  return (
    <span className="inline-flex items-center whitespace-nowrap rounded-sm border border-dashed px-1.5 py-0.5 text-[12px] text-nickel">
      {reason ? UNRANKED_LABEL[reason] : "Not ranked"}
    </span>
  );
}

/** A probability as a number and a thin bar; the bar is decoration, the number is the value. */
export function Prob({ p, tone = "ink" }: { p: number | null; tone?: "ink" | "accent" | "grey" }) {
  const fill = tone === "accent" ? "bg-accent" : tone === "grey" ? "bg-grey" : "bg-nickel";
  return (
    <span className="inline-flex items-center gap-2">
      <span className="tabular w-9 text-right">{pct(p)}</span>
      <span className="hidden h-1 w-12 bg-wash md:inline-block" aria-hidden>
        {p !== null && <span className={`block h-1 ${fill}`} style={{ width: `${Math.round(p * 100)}%` }} />}
      </span>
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
          ? "inline-flex items-center rounded-md border border-ink bg-ink px-3.5 py-2 text-sm font-medium text-white hover:bg-nickel"
          : "inline-flex items-center rounded-md border bg-surface px-3.5 py-2 text-sm font-medium text-ink hover:border-nickel"
      }
    >
      {children}
    </a>
  );
}
