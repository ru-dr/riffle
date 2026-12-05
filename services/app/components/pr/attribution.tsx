// The PR page's waterfall of every input: how the rank gets from a typical PR's to this one's, on a 0..1 axis.
// Same language as the contribution rows above it; the full numbers are in a table.
import type { ReactNode } from "react";
import { GROUP_SHORT, OUTCOME_LABEL, OUTCOMES, signed, waterfall, type Attribution, type Point } from "@/lib/attribution";

const pp = (v: number) => `${signed(v * 100, 1)} pp`;
const pct = (v: number) => `${(Math.min(1, Math.max(0, v)) * 100).toFixed(2)}%`;

const GRID = "grid grid-cols-[minmax(0,1.3fr)_minmax(0,0.7fr)_minmax(8rem,1.4fr)_3.5rem] items-center gap-3";

/** A thin segment on the shared 0..1 rank axis, from one running total to the next. */
function Segment({ from, to, muted }: { from: number; to: number; muted?: boolean }) {
  const up = to >= from;
  const lo = Math.min(from, to);
  return (
    <span className="relative h-2" aria-hidden>
      <span
        className={`absolute inset-y-0 rounded-sm ${up ? "bg-clean" : "bg-alert"} ${muted ? "opacity-40" : ""}`}
        style={{ left: pct(lo), width: `max(1px, ${pct(Math.abs(to - from))})` }}
      />
    </span>
  );
}

export function AttributionWaterfall({ a }: { a: Attribution }) {
  const w = waterfall(a);
  const moved = w.end - w.start;
  return (
    <div>
      <p className="text-[13px] text-nickel">
        A typical PR starts at <span className="tabular font-mono text-ink">{w.start.toFixed(2)}</span>; this one ends at{" "}
        <span className="tabular font-mono text-ink">{w.end.toFixed(2)}</span> (
        <span className={`tabular font-mono ${moved >= 0 ? "text-clean" : "text-alert"}`}>{signed(moved, 2)}</span>).
      </p>

      <ul className="mt-2.5 divide-y divide-stroke/60" aria-label="The rank built up from a typical PR's, largest inputs first">
        <li className={`${GRID} py-1.5 text-[12px] text-grey`}>
          <span>A typical PR</span>
          <span />
          <span className="relative flex h-2 justify-between font-mono text-[10.5px] leading-none" aria-hidden>
            <span>0</span>
            <span>1</span>
          </span>
          <span className="tabular text-right font-mono">{w.start.toFixed(3)}</span>
        </li>
        {w.steps.map((s) => {
          const muted = s.group === null;
          const up = s.rank >= 0;
          return (
            <li key={s.key} className={`${GRID} py-1.5 text-[13px]`}>
              <span
                className={`truncate ${muted ? "text-grey" : "text-ink"}`}
                title={s.group ? `${s.label} (${GROUP_SHORT[s.group]})` : s.label}
              >
                {s.label}
              </span>
              <span className="tabular truncate font-mono text-[12px] text-nickel" title={s.display || undefined}>
                {s.display}
              </span>
              <Segment from={s.from} to={s.to} muted={muted} />
              <span className={`tabular text-right font-mono text-[12px] ${up ? "text-clean" : "text-alert"} ${muted ? "opacity-60" : ""}`}>
                {signed(s.rank)}
              </span>
            </li>
          );
        })}
        <li className={`${GRID} py-1.5 text-[13px] font-medium text-ink`}>
          <span>Rank</span>
          <span />
          <span className="relative h-2" aria-hidden>
            <span className="absolute -inset-y-[3px] w-px bg-ink" style={{ left: pct(w.end) }} />
          </span>
          <span className="tabular text-right font-mono text-[12px]">{w.end.toFixed(2)}</span>
        </li>
      </ul>

      <p className="mt-2 text-[12px] leading-5 text-grey">
        Measured on the model&apos;s LightGBM part; the other members and calibration add {signed(a.blend.rank)}.
      </p>

      <details className="mt-3 rounded-md border">
        <summary className="flex cursor-pointer select-none items-center gap-2 px-3 py-2 text-[13px] text-nickel hover:text-ink">
          <svg viewBox="0 0 16 16" className="chev h-3 w-3 text-grey transition-transform" aria-hidden>
            <path d="M6 3l5 5-5 5" fill="none" stroke="currentColor" strokeWidth="1.6" />
          </svg>
          Show the numbers
        </summary>
        <NumbersTable a={a} />
      </details>
    </div>
  );
}

function NumbersTable({ a }: { a: Attribution }) {
  const row = (key: string, label: ReactNode, value: string, p: Point, total = false) => (
    <tr key={key} className={total ? "font-medium text-ink" : ""}>
      <th scope="row" className="py-1.5 pr-3 text-left font-normal">
        {label}
        {value && <span className="ml-1.5 font-mono text-[11px] text-grey">{value}</span>}
      </th>
      <td className="px-2 text-right">{total ? p.rank.toFixed(3) : signed(p.rank)}</td>
      {OUTCOMES.map((o) => (
        <td key={o} className="px-2 text-right">
          {total ? `${(p[o] * 100).toFixed(1)}%` : pp(p[o])}
        </td>
      ))}
    </tr>
  );
  return (
    <div className="overflow-x-auto border-t px-3 py-2">
      <table className="w-full min-w-[36rem] text-[12px] text-nickel tabular">
        <caption className="sr-only">Every part of this PR&apos;s rank and outcome probabilities; they add up to the final row</caption>
        <thead className="text-grey">
          <tr>
            <th scope="col" className="py-1.5 text-left font-normal">
              Part
            </th>
            <th scope="col" className="px-2 text-right font-normal">
              Rank
            </th>
            {OUTCOMES.map((o) => (
              <th key={o} scope="col" className="px-2 text-right font-normal">
                {OUTCOME_LABEL[o]}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y">
          {row("base", "A typical PR", "", a.base, true)}
          {a.features.map((f) => row(f.feature, f.label, f.display, f))}
          {row("other", `${a.other.count} other inputs together`, "", a.other)}
          {row("blend", "Rest of the blend and calibration", "", a.blend)}
          {row("final", "This PR", "", a.final, true)}
        </tbody>
      </table>
    </div>
  );
}
