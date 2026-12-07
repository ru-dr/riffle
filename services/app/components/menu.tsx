"use client";
// A <details> popover that closes on an outside click, on Escape and after following a link inside it.
import { useEffect, useRef } from "react";

export function Menu({
  summary,
  label,
  children,
  className = "",
}: {
  summary: React.ReactNode;
  label: string;
  children: React.ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const close = () => el.removeAttribute("open");
    const onPointer = (e: PointerEvent) => {
      if (el.open && !el.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && el.open) {
        close();
        el.querySelector("summary")?.focus();
      }
    };
    const onClick = (e: MouseEvent) => {
      if ((e.target as HTMLElement).closest("a")) close();
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    el.addEventListener("click", onClick);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
      el.removeEventListener("click", onClick);
    };
  }, []);
  return (
    <details ref={ref} className={`group relative ${className}`}>
      <summary
        aria-label={label}
        className="flex cursor-pointer list-none items-center gap-2 rounded-md px-1.5 py-1 hover:bg-wash focus-visible:outline-2 focus-visible:outline-accent group-open:bg-wash [&::-webkit-details-marker]:hidden"
      >
        {summary}
        <svg viewBox="0 0 10 6" className="h-1.5 w-2.5 shrink-0 text-grey transition-transform group-open:rotate-180" aria-hidden>
          <path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      </summary>
      <div className="shadow-pop absolute right-0 top-full z-40 mt-2 w-72 max-w-[calc(100vw-2rem)] rounded-lg border bg-raised py-1.5">
        {children}
      </div>
    </details>
  );
}
