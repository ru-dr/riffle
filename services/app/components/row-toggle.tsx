"use client";
// Shows or hides a queue row's inline reasons (the element with id `target`, rendered hidden on the server).
// Space on a focused row presses it (components/shortcuts.tsx).
import { ChevronRight } from "lucide-react";
import { useState } from "react";

export function RowToggle({ target, label }: { target: string; label: string }) {
  const [open, setOpen] = useState(false);
  return (
    <button
      type="button"
      data-expand
      aria-expanded={open}
      aria-controls={target}
      aria-label={`${open ? "Hide" : "Show"} why ${label} ranks here`}
      onClick={() => {
        const el = document.getElementById(target);
        if (el) el.hidden = open;
        setOpen(!open);
      }}
      className="relative z-10 flex size-6 shrink-0 items-center justify-center rounded-md text-grey transition-colors hover:bg-wash hover:text-ink"
    >
      <ChevronRight className={`size-3.5 transition-transform ${open ? "rotate-90" : ""}`} aria-hidden />
    </button>
  );
}
