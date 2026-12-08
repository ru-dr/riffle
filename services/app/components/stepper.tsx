"use client";
// The one numeric control: [−] value [+] with its unit outside the box, the height, border, radius and focus ring of every other control.
// The value is typed freely and commits on blur or Enter (clamped and rounded); arrows step, Shift steps by ten,
// and holding a button repeats. The form posts the committed value from a hidden input.
import { Minus, Plus } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";

/** Fixed width for every stepper, sized for the longest value and unit in the settings ("0.025 error"). */
export const STEPPER_W = "w-[11rem]";

const BTN =
  "flex size-8 shrink-0 items-center justify-center text-grey transition-colors hover:bg-wash hover:text-ink active:bg-stroke/60 disabled:cursor-not-allowed disabled:text-grey/40 disabled:hover:bg-transparent";

/** Clamp to [min, max] and round to `decimals` places; a value that is not a number becomes min. */
export function clampStep(n: number, min: number, max: number, decimals: number): number {
  const v = Math.min(max, Math.max(min, Number.isFinite(n) ? n : min));
  const f = 10 ** decimals;
  return Math.round(v * f) / f;
}

export function Stepper({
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
  describedBy,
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
  /** Decimal places a committed value rounds to. */
  decimals?: number;
  /** Defaults to "<id>-hint" (and "<id>-error" when there is one). */
  describedBy?: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? value;
  const current = useRef(value);
  current.current = value;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const n = Number(value);
  const atMin = Number.isFinite(n) && n <= min;
  const atMax = Number.isFinite(n) && n >= max;

  const stop = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  const set = (v: number) => {
    const next = String(clampStep(v, min, max, decimals));
    current.current = next;
    onChange(next);
  };
  const bump = (d: number) => {
    const c = Number(current.current);
    const next = (Number.isFinite(c) ? c : min) + d;
    set(next);
    if (next <= min || next >= max) stop(); // a disabled button gets no pointerup
  };
  const commit = () => {
    if (draft === null) return;
    setDraft(null);
    if (draft.trim() === "") return; // emptied: keep the last value
    set(Number(draft.replace(",", ".")));
  };

  useEffect(() => stop, []);
  const hold = (d: number) => (e: PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    e.preventDefault(); // keep focus where it is
    commit();
    bump(d);
    const again = (delay: number) => {
      timer.current = setTimeout(() => {
        bump(d);
        again(70);
      }, delay);
    };
    again(400);
  };

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    const big = e.shiftKey ? 10 : 1;
    const from = () => {
      const t = Number((draft ?? value).replace(",", "."));
      setDraft(null);
      return Number.isFinite(t) ? t : min;
    };
    if (e.key === "ArrowUp") set(from() + step * big);
    else if (e.key === "ArrowDown") set(from() - step * big);
    else if (e.key === "PageUp") set(from() + step * 10);
    else if (e.key === "PageDown") set(from() - step * 10);
    else if (e.key === "Home") set(min);
    else if (e.key === "End") set(max);
    else if (e.key === "Enter") commit();
    else if (e.key === "Escape") setDraft(null);
    else return;
    e.preventDefault();
  };

  const chars = Math.max(1, shown.length);
  return (
    <div className={`flex ${STEPPER_W} shrink-0 items-center gap-2`}>
      <div
        className={`flex h-control min-w-0 flex-1 items-stretch overflow-hidden rounded-md border bg-bg text-ui transition-colors hover:border-nickel focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-[var(--rf-focus)] ${error ? "border-alert" : ""}`}
      >
        <button
          type="button"
          tabIndex={-1}
          aria-label={`Decrease by ${step}`}
          disabled={atMin}
          onPointerDown={hold(-step)}
          onPointerUp={stop}
          onPointerLeave={stop}
          onPointerCancel={stop}
          className={`${BTN} border-r`}
        >
          <Minus className="size-3.5" aria-hidden />
        </button>
        <label htmlFor={id} className="flex min-w-0 flex-1 cursor-text items-center justify-center gap-1">
          <input
            id={id}
            type="text"
            role="spinbutton"
            inputMode={decimal ? "decimal" : "numeric"}
            autoComplete="off"
            aria-valuemin={min}
            aria-valuemax={max}
            aria-valuenow={Number.isFinite(n) ? n : undefined}
            aria-valuetext={`${value} ${unit}`.trim()}
            aria-invalid={!!error}
            aria-describedby={describedBy ?? `${id}-hint${error ? ` ${id}-error` : ""}`}
            value={shown}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={onKey}
            style={{ width: `${chars + 0.5}ch`, outline: "none" }}
            className="tabular min-w-0 bg-transparent text-center text-ui text-ink"
          />
        </label>
        <input type="hidden" name={id} value={value} />
        <button
          type="button"
          tabIndex={-1}
          aria-label={`Increase by ${step}`}
          disabled={atMax}
          onPointerDown={hold(step)}
          onPointerUp={stop}
          onPointerLeave={stop}
          onPointerCancel={stop}
          className={`${BTN} border-l`}
        >
          <Plus className="size-3.5" aria-hidden />
        </button>
      </div>
      {/* Fixed width, so the boxes of a column of steppers line up whatever their unit ("error" is the longest). */}
      <label htmlFor={id} className="w-11 shrink-0 text-ui text-grey">
        {unit}
      </label>
    </div>
  );
}
