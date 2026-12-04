"use client";
// The installation's sections. A client component only to mark the current one.
import Link from "next/link";
import { usePathname } from "next/navigation";

export function NavTabs({ id }: { id: string }) {
  const path = usePathname();
  const base = `/i/${id}`;
  const tabs = [
    { href: base, label: "Queue", current: path === base || /\/pull\/\d+$/.test(path) },
    { href: `${base}/repos`, label: "Repositories", current: path.startsWith(`${base}/repos`) },
    { href: `${base}/settings`, label: "Settings", current: path.startsWith(`${base}/settings`) },
  ];
  return (
    <nav aria-label="Sections" className="-mb-px flex gap-1 overflow-x-auto">
      {tabs.map((t) => (
        <Link
          key={t.href}
          href={t.href}
          aria-current={t.current ? "page" : undefined}
          className="whitespace-nowrap border-b-2 border-transparent px-3 py-2.5 text-sm text-grey hover:text-ink aria-[current=page]:border-ink aria-[current=page]:font-medium aria-[current=page]:text-ink"
        >
          {t.label}
        </Link>
      ))}
    </nav>
  );
}
