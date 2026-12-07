"use client";
// The queue's search box. A GET form, so Enter searches without JavaScript; with it, typing searches after a
// short pause, "/" focuses the box and the X clears it. A new search always starts at page 1.
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { SearchField } from "./form";

const DEBOUNCE_MS = 300;

export function QueueSearch({
  action,
  initial,
  placeholder,
  className = "w-full sm:w-[22rem]",
}: {
  action: string;
  initial: string;
  placeholder: string;
  className?: string;
}) {
  const router = useRouter();
  const path = usePathname();
  const params = useSearchParams();
  const [q, setQ] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const go = (value: string) => {
    const next = new URLSearchParams(params.toString());
    next.delete("page");
    if (value.trim()) next.set("q", value.trim());
    else next.delete("q");
    const qs = next.toString();
    router.replace(`${path}${qs ? `?${qs}` : ""}`, { scroll: false });
  };

  const change = (value: string) => {
    setQ(value);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => go(value), DEBOUNCE_MS);
  };

  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);

  // "/" focuses the search, unless the user is already typing somewhere.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName))) return;
      e.preventDefault();
      ref.current?.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  return (
    <form
      action={action}
      method="get"
      role="search"
      className={className}
      onSubmit={(e) => {
        e.preventDefault();
        if (timer.current) clearTimeout(timer.current);
        go(q);
      }}
    >
      {["status", "repo", "band"].map((k) => {
        const v = params.get(k);
        return v ? <input key={k} type="hidden" name={k} value={v} /> : null;
      })}
      <SearchField
        name="q"
        inputRef={ref}
        value={q}
        onChange={change}
        onClear={() => {
          if (timer.current) clearTimeout(timer.current);
          setQ("");
          go("");
          ref.current?.focus();
        }}
        label="Search pull requests"
        placeholder={placeholder}
        hint="/"
      />
    </form>
  );
}
