"use client";
// The installation's sections, as tabs in the top bar.
import { FolderGit2, ListOrdered } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";

function sections(id: string, path: string) {
  const base = `/i/${id}`;
  return [
    { href: base, label: "Queue", icon: ListOrdered, current: path === base || /\/pull\/\d+$/.test(path) },
    { href: `${base}/repos`, label: "Repositories", icon: FolderGit2, current: path.startsWith(`${base}/repos`) },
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
          className="group relative flex items-center gap-2 whitespace-nowrap px-3 text-sm text-grey transition-colors hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent aria-[current=page]:font-medium aria-[current=page]:text-ink aria-[current=page]:after:absolute aria-[current=page]:after:inset-x-3 aria-[current=page]:after:bottom-0 aria-[current=page]:after:h-0.5 aria-[current=page]:after:rounded-full aria-[current=page]:after:bg-accent"
        >
          <t.icon className="size-4 text-grey transition-colors group-hover:text-nickel group-aria-[current=page]:text-ink" aria-hidden />
          {t.label}
        </Link>
      ))}
    </nav>
  );
}
