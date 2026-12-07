"use client";
// Keyboard shortcuts (lib/shortcuts.ts). The page marks what they act on: queue rows' links carry data-row and
// data-gh, an expandable row a button[data-expand], paging and PR-to-PR links rel="prev"/"next", and the PR page's
// GitHub link data-gh. "?" opens a small sheet listing them.
import { Keyboard, X } from "lucide-react";
import { useEffect, useRef } from "react";
import { keyAction, SHEET, type Scope } from "@/lib/shortcuts";

const visible = (el: Element) => (el as HTMLElement).offsetParent !== null;

export function Shortcuts({ scope }: { scope: Scope }) {
  const sheet = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.defaultPrevented) return;
      const t = ev.target as HTMLElement | null;
      const active = document.activeElement as HTMLElement | null;
      const row = active?.matches?.("[data-row]") ? active : null;
      const action = keyAction(
        { key: ev.key, ctrlKey: ev.ctrlKey, metaKey: ev.metaKey, altKey: ev.altKey, tag: t?.tagName, editable: t?.isContentEditable, onRow: !!row },
        scope,
      );
      if (!action) return;
      if (sheet.current?.open && action !== "help") return;
      const click = (sel: string) => {
        const a = [...document.querySelectorAll<HTMLElement>(sel)].find(visible);
        if (!a) return false;
        a.click();
        return true;
      };
      switch (action) {
        case "help":
          if (sheet.current?.open) sheet.current.close();
          else sheet.current?.showModal();
          break;
        case "next":
        case "prev": {
          if (scope === "pr") {
            if (!click(`a[rel="${action}"]`)) return;
            break;
          }
          const rows = [...document.querySelectorAll<HTMLElement>("[data-row]")].filter(visible);
          if (rows.length === 0) return;
          const i = row ? rows.indexOf(row) : -1;
          const next = action === "next" ? rows[Math.min(rows.length - 1, i + 1)] : rows[Math.max(0, i < 0 ? 0 : i - 1)];
          next.focus();
          next.closest("tr, li")?.scrollIntoView({ block: "nearest" });
          break;
        }
        case "github": {
          const url = scope === "queue" ? row?.dataset.gh : [...document.querySelectorAll<HTMLElement>("[data-gh]")].find(visible)?.dataset.gh;
          if (!url) return;
          window.open(url, "_blank", "noopener,noreferrer");
          break;
        }
        case "page-prev":
        case "page-next":
          if (!click(`nav[aria-label="Pages"] a[rel="${action === "page-prev" ? "prev" : "next"}"]`)) return;
          break;
        case "toggle": {
          const btn = row?.closest("tr, li")?.querySelector<HTMLButtonElement>("button[data-expand]");
          if (!btn) return;
          btn.click();
          break;
        }
      }
      ev.preventDefault();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [scope]);

  return (
    <dialog
      ref={sheet}
      aria-labelledby="shortcuts-title"
      className="shadow-pop m-auto w-[min(22rem,calc(100vw-2rem))] rounded-lg border bg-surface p-0 text-ink backdrop:bg-black/30"
      onClick={(e) => {
        if (e.target === e.currentTarget) e.currentTarget.close();
      }}
    >
      <div className="flex items-center justify-between border-b px-4 py-3">
        <h2 id="shortcuts-title" className="flex items-center gap-2 text-title font-semibold">
          <Keyboard className="size-4 text-grey" aria-hidden />
          Keyboard shortcuts
        </h2>
        <button type="button" onClick={() => sheet.current?.close()} className="flex size-7 items-center justify-center rounded-md text-grey hover:bg-wash hover:text-ink" aria-label="Close">
          <X className="size-4" aria-hidden />
        </button>
      </div>
      <dl className="divide-y px-4 py-1">
        {SHEET[scope].map(([keys, what]) => (
          <div key={what} className="flex items-center justify-between gap-4 py-2 text-ui">
            <dt className="text-nickel">{what}</dt>
            <dd className="flex shrink-0 gap-1">
              {keys.map((k) => (
                <kbd key={k} className="inline-flex h-5 min-w-5 items-center justify-center rounded border bg-bg px-1.5 font-mono text-2xs text-ink">
                  {k}
                </kbd>
              ))}
            </dd>
          </div>
        ))}
      </dl>
    </dialog>
  );
}
