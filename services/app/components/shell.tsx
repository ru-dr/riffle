import Link from "next/link";
import { Mark } from "./mark";
import { NavTabs } from "./nav-tabs";
import { Avatar } from "./ui";
import { BASE_PATH } from "@/lib/auth";
import { PLAN_LABEL, type Plan } from "@/lib/queries";
import type { Installation, Session } from "@/lib/session";

/** The page frame: brand, org switcher with the current account's plan, the signed-in user, the installation's sections. */
export function Shell({
  session,
  current,
  plan,
  children,
}: {
  session?: Session | null;
  current?: Installation;
  plan?: Plan["plan"];
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-h-screen flex-col">
      <header className="sticky top-0 z-30 border-b bg-surface/90 backdrop-blur supports-[backdrop-filter]:bg-surface/80">
        <div className="mx-auto flex h-14 max-w-6xl items-center gap-3 px-4 sm:px-6">
          <Link href="/" className="flex items-center gap-2 text-ink" aria-label="Riffle home">
            <Mark aria-hidden className="h-4 w-auto" />
            <span className="text-[15px] font-semibold tracking-tight">Riffle</span>
          </Link>
          {session && session.installations.length > 0 && (
            <>
              <span className="text-stroke" aria-hidden>
                /
              </span>
              <OrgSwitcher installations={session.installations} current={current} />
              {current && plan && <PlanBadge plan={plan} />}
            </>
          )}
          <div className="ml-auto flex items-center gap-3 text-sm">
            {session && (
              <>
                <span className="hidden items-center gap-2 text-nickel sm:flex">
                  <Avatar src={session.user.avatar_url} size={22} />
                  {session.user.login}
                </span>
                <form action={`${BASE_PATH}/auth/logout`} method="post">
                  <button
                    type="submit"
                    className="rounded-md border bg-surface px-2.5 py-1 text-[13px] font-medium text-nickel hover:border-nickel hover:text-ink"
                  >
                    Sign out
                  </button>
                </form>
              </>
            )}
          </div>
        </div>
        {current && (
          <div className="mx-auto max-w-6xl px-2 sm:px-4">
            <NavTabs id={current.id} />
          </div>
        )}
      </header>
      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6">{children}</main>
      <footer className="border-t">
        <p className="mx-auto max-w-6xl px-4 py-4 text-xs text-grey sm:px-6">
          Riffle orders the review queue. It never merges, approves or hides a pull request.
        </p>
      </footer>
    </div>
  );
}

/**
 * Switch between the accounts the user can see. A plain <details> list of links: no client script,
 * and each entry is an ordinary page, so a tenant is always chosen by its URL.
 */
function OrgSwitcher({ installations, current }: { installations: Installation[]; current?: Installation }) {
  return (
    <details className="group relative">
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-md border bg-surface px-2.5 py-1 text-sm font-medium hover:border-nickel">
        {current ? <Account installation={current} /> : <span className="text-grey">Choose an account</span>}
        <svg viewBox="0 0 10 6" className="h-1.5 w-2.5 text-grey group-open:rotate-180" aria-hidden>
          <path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      </summary>
      <div className="shadow-pop absolute left-0 z-40 mt-1 w-64 rounded-md border bg-raised py-1">
        <p className="px-3 pb-1 pt-1.5 text-[11px] font-medium uppercase tracking-wider text-grey">Accounts</p>
        <ul>
          {installations.map((i) => (
            <li key={i.id}>
              <Link
                href={`/i/${i.id}`}
                aria-current={current?.id === i.id ? "page" : undefined}
                className="flex items-center justify-between px-3 py-1.5 text-sm hover:bg-wash aria-[current=page]:font-semibold"
              >
                <Account installation={i} />
                <span className="text-[11px] text-grey">{i.account_type === "User" ? "user" : "org"}</span>
              </Link>
            </li>
          ))}
        </ul>
        <div className="mt-1 border-t px-3 pb-1 pt-1.5">
          <a href={`${BASE_PATH}/auth/refresh?next=/`} className="text-[13px] text-accent hover:underline">
            Refresh list
          </a>
        </div>
      </div>
    </details>
  );
}

function PlanBadge({ plan }: { plan: Plan["plan"] }) {
  return (
    <span
      title={`This account is on the ${PLAN_LABEL[plan]} plan`}
      className={`rounded-sm border px-1.5 py-0.5 text-[11px] font-medium uppercase tracking-wider ${
        plan === "pro" ? "border-accent text-accent" : "text-grey"
      }`}
    >
      {PLAN_LABEL[plan]}
    </span>
  );
}

function Account({ installation }: { installation: Installation }) {
  return (
    <span className="flex items-center gap-2">
      {installation.avatar_url ? (
        // eslint-disable-next-line @next/next/no-img-element -- a 20px avatar from GitHub; no optimisation needed
        <img src={installation.avatar_url} alt="" width={18} height={18} className="rounded-sm" />
      ) : (
        <span className="h-[18px] w-[18px] rounded-sm bg-wash" aria-hidden />
      )}
      <span className="truncate">{installation.account_login}</span>
    </span>
  );
}
