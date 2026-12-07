"use client";
// The installation's sections, as tabs in the top bar.
import Link from "next/link";
import { usePathname } from "next/navigation";

function sections(id: string, path: string) {
  const base = `/i/${id}`;
  return [
    { href: base, label: "Queue", current: path === base || /\/pull\/\d+$/.test(path) },
    { href: `${base}/repos`, label: "Repositories", current: path.startsWith(`${base}/repos`) },
    { href: `${base}/settings`, label: "Settings", current: path.startsWith(`${base}/settings`) },
  ];
}

export function NavTabs({ id }: { id: string }) {
  const tabs = sections(id, usePathname());
  return (
    <nav aria-label="Sections" className="flex h-full items-stretch gap-1 overflow-x-auto">
      {tabs.map((t) => (
        <Link
          key={t.href}
          href={t.href}
          aria-current={t.current ? "page" : undefined}
          className="relative flex items-center whitespace-nowrap px-3 text-sm text-grey transition-colors hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent aria-[current=page]:font-medium aria-[current=page]:text-ink aria-[current=page]:after:absolute aria-[current=page]:after:inset-x-3 aria-[current=page]:after:bottom-0 aria-[current=page]:after:h-0.5 aria-[current=page]:after:rounded-full aria-[current=page]:after:bg-accent"
        >
          {t.label}
        </Link>
      ))}
    </nav>
  );
}
