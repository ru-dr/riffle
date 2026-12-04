"use client";
// The installation's sections: tabs under the top bar on small screens, a vertical list in the
// sidebar from lg. A client component only to mark the current one.
import Link from "next/link";
import { usePathname } from "next/navigation";

const ICON: Record<string, React.ReactNode> = {
  Queue: <path d="M3 4.5h10M3 8h10M3 11.5h6" />,
  Repositories: (
    <>
      <path d="M4 2.5h7.5a1 1 0 011 1v9a1 1 0 01-1 1H4a1 1 0 01-1-1v-9a1 1 0 011-1z" />
      <path d="M3 10.5h9.5M6 2.5v8" />
    </>
  ),
  Settings: (
    <>
      <path d="M2.5 5h6M11.5 5h2M2.5 11h2M7.5 11h6" />
      <circle cx="10" cy="5" r="1.5" />
      <circle cx="6" cy="11" r="1.5" />
    </>
  ),
};

function sections(id: string, path: string) {
  const base = `/i/${id}`;
  return [
    { href: base, label: "Queue", current: path === base || /\/pull\/\d+$/.test(path) },
    { href: `${base}/repos`, label: "Repositories", current: path.startsWith(`${base}/repos`) },
    { href: `${base}/settings`, label: "Settings", current: path.startsWith(`${base}/settings`) },
  ];
}

export function NavTabs({ id, variant = "tabs" }: { id: string; variant?: "tabs" | "side" }) {
  // In the sidebar, Settings sits in the account menu at the bottom (components/shell.tsx).
  const tabs = sections(id, usePathname()).filter((t) => variant !== "side" || t.label !== "Settings");
  if (variant === "side") {
    return (
      <nav aria-label="Sections">
        <ul className="space-y-0.5">
          {tabs.map((t) => (
            <li key={t.href}>
              <Link
                href={t.href}
                aria-current={t.current ? "page" : undefined}
                className="relative flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm text-nickel transition-colors hover:bg-wash hover:text-ink aria-[current=page]:bg-wash aria-[current=page]:font-medium aria-[current=page]:text-ink aria-[current=page]:before:absolute aria-[current=page]:before:inset-y-1.5 aria-[current=page]:before:-left-3 aria-[current=page]:before:w-[3px] aria-[current=page]:before:rounded-r aria-[current=page]:before:bg-accent [&[aria-current=page]_svg]:text-accent"
              >
                <svg
                  viewBox="0 0 16 16"
                  className="h-4 w-4 shrink-0 text-grey"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden
                >
                  {ICON[t.label]}
                </svg>
                {t.label}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
    );
  }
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
