import Link from "next/link";
import { Lockup } from "./lockup";
import { NavTabs } from "./nav-tabs";
import { Avatar } from "./ui";
import { BASE_PATH } from "@/lib/auth";
import { PLAN_LABEL, type Plan } from "@/lib/queries";
import { setPlan } from "@/app/i/[installation]/plan-action";
import type { Installation, Session } from "@/lib/session";

/**
 * The page frame. Inside an installation: a sidebar from lg (brand, org switcher with the plan,
 * sections, the signed-in user) and a top bar with tabs below lg. Elsewhere (the account list): the
 * top bar alone. The content column is fluid; pages decide their own measure.
 */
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
  const hasAccounts = !!session && session.installations.length > 0;
  return (
    <div className="min-h-screen lg:flex">
      {current && (
        // The column stretches the page's full height (its border and surface run to the footer);
        // its content sticks to the top of the viewport while the page scrolls.
        <aside className="hidden w-60 shrink-0 border-r bg-surface lg:block" aria-label="Riffle">
          <div className="sticky top-0 flex h-screen flex-col">
            <div className="flex h-16 shrink-0 items-center px-5">
              <Brand where="side" />
            </div>
            <div className="px-3 pt-1">
              <NavTabs id={current.id} variant="side" />
            </div>
            <div className="mt-auto p-3">
              {session && (
                <AccountMenu session={session} current={current} plan={plan} />
              )}
            </div>
          </div>
        </aside>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <header
          className={`sticky top-0 z-30 border-b bg-surface/90 backdrop-blur supports-[backdrop-filter]:bg-surface/80 ${current ? "lg:hidden" : ""}`}
        >
          <div className={`flex h-14 items-center gap-3 px-4 sm:px-6 ${current ? "" : "mx-auto max-w-6xl"}`}>
            <Brand where="top" />
            {hasAccounts && (
              <>
                <span className="text-stroke" aria-hidden>
                  /
                </span>
                <OrgSwitcher installations={session!.installations} current={current} />
                {current && plan && <PlanBadge plan={plan} />}
              </>
            )}
            <div className="ml-auto flex items-center gap-3 text-sm">{session && <UserBox session={session} compact />}</div>
          </div>
          {current && (
            <div className="px-2 sm:px-4">
              <NavTabs id={current.id} />
            </div>
          )}
        </header>
        <main
          className={`w-full flex-1 px-4 py-6 sm:px-6 lg:py-8 ${current ? "lg:px-8 2xl:px-12" : "mx-auto max-w-6xl"}`}
        >
          {children}
        </main>
        <footer className="border-t">
          <p className={`px-4 py-4 text-xs text-grey sm:px-6 ${current ? "lg:px-8 2xl:px-12" : "mx-auto max-w-6xl"}`}>
            Riffle orders the review queue. It never merges, approves or hides a pull request.
          </p>
        </footer>
      </div>
    </div>
  );
}

function Brand({ where }: { where: "side" | "top" }) {
  return (
    <Link href="/" className="flex items-center gap-2 rounded-sm text-ink" aria-label="Riffle home">
      <Lockup aria-hidden className={where === "side" ? "h-[18px] w-auto" : "h-4 w-auto"} />
    </Link>
  );
}

/** The signed-in user and sign-out: a row in the top bar, a block at the foot of the sidebar. */
function UserBox({ session, compact }: { session: Session; compact?: boolean }) {
  return (
    <div className={`flex items-center gap-3 ${compact ? "" : "justify-between"}`}>
      <span className={`min-w-0 items-center gap-2 text-sm text-nickel ${compact ? "hidden sm:flex" : "flex"}`}>
        <Avatar src={session.user.avatar_url} size={22} />
        <span className="truncate">{session.user.login}</span>
      </span>
      <form action={`${BASE_PATH}/auth/logout`} method="post">
        <button
          type="submit"
          className="whitespace-nowrap rounded-md border bg-surface px-2.5 py-1 text-[13px] font-medium text-nickel hover:border-nickel hover:text-ink"
        >
          Sign out
        </button>
      </form>
    </div>
  );
}

/**
 * Switch between the accounts the user can see. A plain <details> list of links: no client script,
 * and each entry is an ordinary page, so a tenant is always chosen by its URL.
 */
function OrgSwitcher({
  installations,
  current,
  plan,
  wide,
}: {
  installations: Installation[];
  current?: Installation;
  plan?: Plan["plan"];
  wide?: boolean;
}) {
  return (
    <details className={`group relative ${wide ? "w-full" : "min-w-0"}`}>
      <summary
        className={`flex cursor-pointer list-none items-center gap-2 rounded-md border bg-surface px-2.5 py-1 text-sm font-medium hover:border-nickel ${wide ? "w-full justify-between rounded-lg px-2.5 py-2 hover:bg-wash" : ""}`}
      >
        {current && wide ? (
          <span className="flex min-w-0 items-center gap-2.5">
            <Avatar src={current.avatar_url ?? null} size={28} />
            <span className="min-w-0 text-left">
              <span className="block truncate text-sm font-semibold text-ink">{current.account_login}</span>
              <span className="flex items-center gap-1.5 text-[11.5px] font-normal text-grey">
                {plan ? <PlanBadge plan={plan} /> : null}
                {current.account_type === "User" ? "Personal" : "Organization"}
              </span>
            </span>
          </span>
        ) : current ? (
          <Account installation={current} />
        ) : (
          <span className="text-grey">Choose an account</span>
        )}
        <svg viewBox="0 0 10 6" className="h-1.5 w-2.5 text-grey group-open:rotate-180" aria-hidden>
          <path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      </summary>
      <div className={`shadow-pop absolute left-0 z-40 mt-1 rounded-md border bg-raised py-1 ${wide ? "w-full" : "w-64 max-w-[calc(100vw-2rem)]"}`}>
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
      className={`inline-flex shrink-0 items-center rounded-[5px] px-1.5 text-[11px] font-medium leading-[18px] ${plan === "pro" ? "bg-[#758BFD]/20 text-[#3f4fcf] dark:text-[#AEB8FE]" : "bg-grey/15 text-nickel"}`}
    >
      {PLAN_LABEL[plan]}
    </span>
  );
}

function Account({ installation }: { installation: Installation }) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      {installation.avatar_url ? (
        // eslint-disable-next-line @next/next/no-img-element -- a 20px avatar from GitHub; no optimisation needed
        <img src={installation.avatar_url} alt="" width={18} height={18} className="shrink-0 rounded-sm" />
      ) : (
        <span className="h-[18px] w-[18px] shrink-0 rounded-sm bg-wash" aria-hidden />
      )}
      <span className="truncate">{installation.account_login}</span>
    </span>
  );
}


/**
 * The foot of the sidebar: the account this page belongs to (its plan, and the signed-in user under
 * it), opening upwards into the other accounts and sign-out. One block, so the account is not shown
 * twice. A plain <details>: no client script, and each account is an ordinary link.
 */
function AccountMenu({ session, current, plan }: { session: Session; current: Installation; plan?: Plan["plan"] }) {
  const same = current.account_login === session.user.login;
  return (
    <details className="group relative">
      <summary className="flex cursor-pointer list-none items-center gap-2.5 rounded-lg border border-transparent px-2 py-2 hover:border-stroke hover:bg-wash group-open:border-stroke group-open:bg-wash">
        <Avatar src={current.avatar_url ?? session.user.avatar_url} size={30} />
        <span className="min-w-0 flex-1 text-left">
          <span className="flex items-center gap-1.5">
            <span className="truncate text-sm font-semibold text-ink">{current.account_login}</span>
            {plan && <PlanBadge plan={plan} />}
          </span>
          <span className="block truncate text-[12px] text-grey">
            {same ? "Personal account" : `Signed in as ${session.user.login}`}
          </span>
        </span>
        <svg viewBox="0 0 10 6" className="h-1.5 w-2.5 shrink-0 rotate-180 text-grey group-open:rotate-0" aria-hidden>
          <path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      </summary>
      <div className="shadow-pop absolute bottom-full left-0 z-40 mb-2 w-full min-w-[15rem] rounded-lg border bg-raised py-1.5">
        <p className="px-3 pb-1 pt-1 text-[11px] font-medium uppercase tracking-wider text-grey">Accounts</p>
        <ul>
          {session.installations.map((i) => (
            <li key={i.id}>
              <Link
                href={`/i/${i.id}`}
                aria-current={current.id === i.id ? "page" : undefined}
                className="flex items-center gap-2 px-3 py-1.5 text-sm text-nickel hover:bg-wash hover:text-ink aria-[current=page]:text-ink"
              >
                <Avatar src={i.avatar_url ?? null} size={18} />
                <span className="min-w-0 flex-1 truncate">{i.account_login}</span>
                {current.id === i.id ? (
                  <svg viewBox="0 0 12 12" className="h-3 w-3 text-accent" aria-label="current">
                    <path d="M2 6.5l2.5 2.5L10 3.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
                  </svg>
                ) : (
                  <span className="text-[11px] text-grey">{i.account_type === "User" ? "user" : "org"}</span>
                )}
              </Link>
            </li>
          ))}
        </ul>
        <div className="mt-1 border-t px-3 py-2">
          <p className="flex items-baseline gap-2 whitespace-nowrap text-[11px] font-medium uppercase tracking-wider text-grey">
            Plan
            <span className="truncate text-[10.5px] normal-case tracking-normal text-grey/80">· test only, no billing</span>
          </p>
          <form action={setPlan} className="mt-1.5 grid grid-cols-2 gap-1 rounded-md border bg-bg p-0.5">
            <input type="hidden" name="tenant" value={current.id} />
            <input type="hidden" name="back" value={`/i/${current.id}`} />
            {(["free", "pro"] as const).map((p) => (
              <button
                key={p}
                type="submit"
                name="plan"
                value={p}
                aria-pressed={plan === p}
                className="rounded px-2 py-1 text-[12px] font-medium text-nickel hover:text-ink aria-pressed:bg-wash aria-pressed:text-ink aria-pressed:shadow-[inset_0_0_0_1px_var(--color-stroke)]"
              >
                {PLAN_LABEL[p]}
              </button>
            ))}
          </form>
          <p className="mt-1.5 text-[11.5px] leading-4 text-grey">
            {plan === "pro" ? "All repos ranked, per-repo models." : "5 repos ranked, global model."}
          </p>
        </div>
        <div className="mt-1 border-t px-1 pt-1">
          <Link href={`/i/${current.id}/settings`} className="flex items-center gap-2 rounded-md px-2 py-1.5 text-[13px] text-nickel hover:bg-wash hover:text-ink">
            <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden>
              <path d="M2.5 5h6M11.5 5h2M2.5 11h2M7.5 11h6" />
              <circle cx="10" cy="5" r="1.5" />
              <circle cx="6" cy="11" r="1.5" />
            </svg>
            Settings
          </Link>
          <a href={`${BASE_PATH}/auth/refresh?next=/`} className="block rounded-md px-2 py-1.5 text-[13px] text-nickel hover:bg-wash hover:text-ink">
            Refresh accounts
          </a>
          <form action={`${BASE_PATH}/auth/logout`} method="post">
            <button type="submit" className="w-full rounded-md px-2 py-1.5 text-left text-[13px] text-nickel hover:bg-wash hover:text-ink">
              Sign out{!same ? ` ${session.user.login}` : ""}
            </button>
          </form>
        </div>
      </div>
    </details>
  );
}
