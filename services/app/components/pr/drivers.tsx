// The inputs that moved a PR's rank, largest first, as signed bars centred on zero: the PR page's drivers and the
// queue's inline reasons.
import { INPUT_LIST, InputRow } from "@/components/pr/input-row";
import { DRIVERS_NAMED, waterfall, type Attribution } from "@/lib/attribution";

/** The inputs with the biggest parts of the rank: name, this PR's value, and a signed bar of the part. */
export function Drivers({ a, named = DRIVERS_NAMED, rest = true }: { a: Attribution; named?: number; rest?: boolean }) {
  // Same rows as the waterfall, with fewer inputs named: both come from waterfall(), so the parts agree.
  // rest=false keeps only the named inputs (the queue's inline reasons).
  const all = waterfall(a, named).steps;
  const steps = rest ? all : all.filter((s) => s.group !== null);
  const max = Math.max(1e-6, ...steps.map((s) => Math.abs(s.rank)));
  const Row = ({ label, value, rank, muted }: { label: string; value?: string; rank: number; muted?: boolean }) => {
    const up = rank >= 0;
    return (
      <InputRow
        name={<span className={muted ? "text-grey" : "text-ink"}>{label}</span>}
        value={value}
        bar={
          <span className="relative block h-2" aria-hidden>
            <span className="absolute -inset-y-[3px] left-1/2 w-px bg-stroke" />
            <span
              className={`absolute inset-y-0 rounded-sm ${up ? "left-1/2 bg-clean" : "right-1/2 bg-alert"} ${muted ? "opacity-40" : ""}`}
              style={{ width: `${(Math.abs(rank) / max) * 50}%` }}
            />
          </span>
        }
        number={
          <span className={`${up ? "text-clean" : "text-alert"} ${muted ? "opacity-60" : ""}`}>
            {up ? "+" : "−"}
            {Math.abs(rank).toFixed(3)}
          </span>
        }
      />
    );
  };
  return (
    <ul className={INPUT_LIST} aria-label="Inputs that moved the rank, largest first">
      {steps.map((s) => (
        <Row key={s.key} label={s.label} value={s.display || undefined} rank={s.rank} muted={s.group === null} />
      ))}
    </ul>
  );
}
