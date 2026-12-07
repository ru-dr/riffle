// Form primitives shared by every settings section and filter bar. One look per control:
// a setting row is a fixed grid (label and help | optional slider | value), and every value control
// (stepper, switch) sits in one right-hand column of the same width, so they line up down a section.
import { Check, Minus, Plus, Search, X } from "lucide-react";
import { FIELD, FIELD_SM, Tag } from "./ui";

export type SectionStatus = "saved" | "error" | null;

/** A section's result after a save: "Saved" when its changes were stored, a tag when it holds an error. */
export function StatusNote({ status }: { status?: SectionStatus }) {
  if (status === "saved")
    return (
      <span className="toast-in inline-flex items-center gap-1 text-ui font-medium text-accent" role="status">
        <Check className="size-3.5" aria-hidden />
        Saved
      </span>
    );
  if (status === "error") return <Tag tone="alert">Fix the errors below</Tag>;
  return null;
}

/** A settings section: a title and one line above a bordered list of rows. */
export function Section({
  id,
  title,
  description,
  aside,
  status,
  children,
}: {
  id: string;
  title: string;
  description?: string;
  aside?: React.ReactNode;
  /** Shown beside the title after a save. */
  status?: SectionStatus;
  children: React.ReactNode;
}) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="scroll-mt-20">
      <div className="mb-3 flex items-end justify-between gap-4">
        <div className="min-w-0">
          <h2 id={`${id}-title`} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-title font-semibold">
            {title}
            <StatusNote status={status} />
          </h2>
          {description && <p className="mt-0.5 text-ui text-grey">{description}</p>}
        </div>
        {aside}
      </div>
      <div className="divide-y rounded-lg border bg-surface">{children}</div>
    </section>
  );
}

/** The value column's width: the widest value control (the stepper), in em so it grows with the text. */
const VALUE = "sm:w-[12.5em]";

/**
 * One setting. From sm: label and help on the left; on the right an optional slider, then the value
 * control in a fixed-width column, right-aligned, so every stepper and switch of a section shares one edge.
 */
export function Row({
  label,
  htmlFor,
  help,
  error,
  slider,
  children,
}: {
  label: React.ReactNode;
  htmlFor: string;
  help: string;
  error?: string;
  /** A slider for the glance, placed between the label and the value. */
  slider?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="px-4 py-3.5 sm:px-5">
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center sm:gap-x-8">
        <div className="min-w-0">
          <label htmlFor={htmlFor} className="block cursor-pointer text-sm font-medium">
            {label}
          </label>
          <p id={`${htmlFor}-hint`} className="mt-0.5 text-ui text-grey">
            {help}
          </p>
        </div>
        <div className="flex min-w-0 items-center gap-4 sm:justify-end">
          {slider && <div className="min-w-0 flex-1 sm:w-40 sm:flex-none lg:w-52">{slider}</div>}
          <div className={`flex shrink-0 text-ui sm:justify-end ${VALUE}`}>{children}</div>
        </div>
      </div>
      {error && <FieldError id={`${htmlFor}-error`}>{error}</FieldError>}
    </div>
  );
}

/** A heading row for a choice that needs the full width (radio cards). */
export function BlockRow({ id, label, help, error, children }: { id: string; label: string; help: string; error?: string; children: React.ReactNode }) {
  return (
    <div className="px-4 py-4 sm:px-5">
      <p id={`${id}-label`} className="text-sm font-medium">
        {label}
      </p>
      <p className="mt-0.5 text-ui text-grey">{help}</p>
      <div className="mt-3">{children}</div>
      {error && <FieldError id={`${id}-error`}>{error}</FieldError>}
    </div>
  );
}

export function FieldError({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    <p id={id} className="mt-2 text-ui text-alert sm:text-right">
      {children}
    </p>
  );
}

/** A slider that mirrors a number input; hidden from assistive tech, the input is the value. */
export function RangeSlider({
  value,
  onChange,
  min,
  max,
  step,
}: {
  value: string;
  onChange: (v: string) => void;
  min: number;
  max: number;
  step: number;
}) {
  const n = Number(value);
  const clamped = Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : min;
  return (
    <input
      type="range"
      min={min}
      max={max}
      step={step}
      value={clamped}
      onChange={(e) => onChange(e.target.value)}
      aria-hidden
      tabIndex={-1}
      className="rf-range w-full min-w-0"
      style={{ "--p": `${((clamped - min) / (max - min)) * 100}%` } as React.CSSProperties}
    />
  );
}

/**
 * A number with its unit and small steppers. Every stepper has the same width: the input and the unit
 * have fixed slots (in em), whatever the unit's length.
 */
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
}) {
  const bump = (d: number) => {
    const n = Number(value);
    const next = Math.min(max, Math.max(min, (Number.isFinite(n) ? n : min) + d));
    const f = 10 ** decimals;
    onChange(String(Math.round(next * f) / f));
  };
  const btn =
    "flex h-full w-[2.25em] shrink-0 items-center justify-center text-grey transition-colors hover:bg-wash hover:text-ink disabled:pointer-events-none disabled:opacity-40";
  return (
    <div
      className={`flex h-control w-[12.5em] shrink-0 items-stretch overflow-hidden rounded-md border bg-bg text-ui transition-colors focus-within:border-transparent focus-within:shadow-[0_0_0_2px_var(--rf-focus)] hover:border-nickel ${error ? "border-alert" : ""}`}
    >
      <button type="button" tabIndex={-1} aria-hidden onClick={() => bump(-step)} className={`${btn} border-r`}>
        <Minus className="size-3" aria-hidden />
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
        className="rf-num tabular min-w-0 flex-1 bg-transparent px-1 text-right text-ui text-ink outline-none disabled:opacity-60"
      />
      <span className="flex w-[3.5em] shrink-0 items-center pl-1.5 text-ui text-grey" aria-hidden>
        {unit}
      </span>
      <button type="button" tabIndex={-1} aria-hidden onClick={() => bump(step)} className={`${btn} border-l`}>
        <Plus className="size-3" aria-hidden />
      </button>
    </div>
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
        <span className="flex flex-wrap items-center gap-x-2">
          <span className="text-sm font-medium">{title}</span>
          {tag && <span className="text-xs text-grey">{tag}</span>}
        </span>
        <span className="mt-0.5 block text-ui text-nickel">{line}</span>
      </span>
    </label>
  );
}

/**
 * A search box: the Search icon, the input and a clear button once there is text. Controlled by the caller;
 * `size` sm matches the filter bars' other small controls.
 */
export function SearchField({
  value,
  onChange,
  onClear,
  label,
  placeholder,
  name,
  size = "md",
  inputRef,
  className = "",
  hint,
}: {
  value: string;
  onChange: (v: string) => void;
  onClear: () => void;
  label: string;
  placeholder: string;
  name?: string;
  size?: "sm" | "md";
  inputRef?: React.Ref<HTMLInputElement>;
  className?: string;
  /** A key shown at the right edge while empty, e.g. "/". */
  hint?: string;
}) {
  return (
    <div className={`relative min-w-0 ${className}`}>
      <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-grey" aria-hidden />
      <input
        ref={inputRef}
        type="search"
        name={name}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        aria-label={label}
        autoComplete="off"
        className={`${size === "sm" ? FIELD_SM : FIELD} w-full pl-8 pr-9 [&::-webkit-search-cancel-button]:hidden`}
      />
      {value ? (
        <button
          type="button"
          onClick={onClear}
          aria-label="Clear search"
          className="absolute right-1 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded text-grey hover:bg-wash hover:text-ink"
        >
          <X className="size-3.5" aria-hidden />
        </button>
      ) : hint ? (
        <kbd className="pointer-events-none absolute right-2 top-1/2 hidden h-5 min-w-5 -translate-y-1/2 items-center justify-center rounded border bg-surface px-1 font-mono text-2xs leading-none text-grey sm:flex" aria-hidden>
          {hint}
        </kbd>
      ) : null}
    </div>
  );
}

export function Dot() {
  return (
    <span className="mx-1.5 text-grey/70" aria-hidden>
      ·
    </span>
  );
}
