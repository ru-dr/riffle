import Link from "next/link";
import { Check, Settings } from "lucide-react";
import { Lockup } from "./lockup";
import { Menu } from "./menu";
import { NavTabs } from "./nav-tabs";
import { Avatar } from "./ui";
import { BASE_PATH } from "@/lib/auth";
import { PLAN_LABEL, type Plan } from "@/lib/queries";
import { setPlan } from "@/app/i/[installation]/plan-action";
import type { Installation, Session } from "@/lib/session";

/** One content width for the bar, the page and the footer, so their edges line up. */
const FRAME = "mx-auto w-full max-w-[120rem] px-4 sm:px-6 lg:px-10";

/** The page frame: one top bar (brand, sections, account), the page, and the footer. */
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
        <div className={`${FRAME} flex h-14 items-center gap-6`}>
          <Brand />
          {current && (
            <div className="hidden h-full md:block">
              <NavTabs id={current.id} />
            </div>
          )}
          <div className="ml-auto flex items-center">
            {session && current ? (
              <AccountMenu session={session} current={current} plan={plan} />
            ) : session ? (
              <SignOut session={session} />
            ) : null}
          </div>
        </div>
        {current && (
          <div className="h-11 border-t px-2 md:hidden">
            <NavTabs id={current.id} />
          </div>
        )}
      </header>
      <main className={`${FRAME} flex-1 py-6 lg:py-8`}>{children}</main>
      <footer className="border-t">
        <p className={`${FRAME} py-4 text-xs text-grey`}>
          Riffle orders the review queue. It never merges, approves or hides a pull request.
        </p>
      </footer>
    </div>
  );
}

function Brand() {
  return (
    <Link href="/" className="flex shrink-0 items-center rounded-sm text-ink focus-visible:outline-2 focus-visible:outline-accent" aria-label="Riffle home">
      <Lockup aria-hidden className="h-[18px] w-auto" />
    </Link>
  );
}

/** Outside an installation: who is signed in, and sign-out. */
function SignOut({ session }: { session: Session }) {
  return (
    <div className="flex items-center gap-3">
      <span className="hidden min-w-0 items-center gap-2 text-sm text-nickel sm:flex">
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

/** The account: who and which plan in the bar; other accounts, the plan switch and sign-out in its menu. */
function AccountMenu({ session, current, plan }: { session: Session; current: Installation; plan?: Plan["plan"] }) {
  const same = current.account_login === session.user.login;
  return (
    <Menu
      label={`Account ${current.account_login}`}
      summary={
        <span className="flex min-w-0 items-center gap-2">
          <Avatar src={current.avatar_url ?? session.user.avatar_url} size={24} />
          <span className="max-w-[10rem] truncate text-sm font-medium text-ink">{current.account_login}</span>
          {plan && <PlanBadge plan={plan} />}
        </span>
      }
    >
      <p className="px-3 pb-1 pt-1 text-[12px] text-grey">{same ? "Personal account" : `Signed in as ${session.user.login}`}</p>
      <ul className="border-t pt-1">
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
                <Check className="size-3.5 text-accent" aria-label="current" />
              ) : (
                <span className="text-[11px] text-grey">{i.account_type === "User" ? "user" : "org"}</span>
              )}
            </Link>
          </li>
        ))}
      </ul>
      <div className="mt-1 border-t px-3 py-2.5">
        <p className="text-[12px] text-grey">Plan · test only, no billing</p>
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
        <p className="mt-1.5 text-[12px] leading-4 text-grey">
          {plan === "pro" ? "All repos ranked, per-repo models." : "5 repos ranked, global model."}
        </p>
      </div>
      <div className="border-t px-1 pt-1">
        <Link
          href={`/i/${current.id}/settings`}
          className="flex items-center gap-2 rounded-md px-2 py-1.5 text-[13px] text-nickel hover:bg-wash hover:text-ink"
        >
          <Settings className="size-3.5" aria-hidden />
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
    </Menu>
  );
}
