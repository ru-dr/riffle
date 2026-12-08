import Link from "next/link";
import { Check, LogOut, RefreshCw, Settings, UserPlus } from "lucide-react";
import { Lockup } from "./lockup";
import { Menu } from "./menu";
import { NavTabs } from "./nav-tabs";
import { AccountAvatar, Avatar, button, MENU_ITEM, SEGMENT, SEGMENTED, Tag } from "./ui";
import { BASE_PATH } from "@/lib/auth";
import { PLAN_LABEL, type Plan } from "@/lib/queries";
import { setPlan } from "@/app/i/[installation]/plan-action";
import { MAX_ACCOUNTS, type Installation, type Session } from "@/lib/session";

/** One content width for the bar, the page and the footer, so their edges line up. */
const FRAME = "mx-auto w-full max-w-[120rem] px-4 sm:px-6 lg:px-10";

/** The page frame: one top bar (brand, sections, account), the page, and the footer. */
export function Shell({
  session,
  others = [],
  current,
  plan,
  children,
}: {
  session?: Session | null;
  /** The other accounts signed in on this browser, to switch to. */
  others?: Session[];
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
              <AccountMenu session={session} others={others} current={current} plan={plan} />
            ) : session ? (
              <SignOut session={session} others={others} />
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

/** Outside an installation: who is signed in, the other accounts to switch to, adding one, and sign-out. */
function SignOut({ session, others }: { session: Session; others: Session[] }) {
  return (
    <Menu
      label={`Signed in as ${session.user.login}`}
      summary={
        <span className="flex min-w-0 items-center gap-2 text-ui text-nickel">
          <Avatar src={session.user.avatar_url} size={22} />
          <span className="max-w-[10rem] truncate">{session.user.login}</span>
        </span>
      }
    >
      <SignedIn session={session} others={others} />
    </Menu>
  );
}

/**
 * The GitHub accounts signed in on this browser: switch to another, add one (GitHub's account picker), sign out
 * of the one in use or of all. Each account sees only its own installations.
 */
function SignedIn({ session, others }: { session: Session; others: Session[] }) {
  const ITEM = `${MENU_ITEM} w-full text-left`;
  return (
    <>
      <p className="px-3 pb-1.5 pt-1 text-xs text-grey">GitHub accounts</p>
      <ul className="px-1">
        <li className={`${MENU_ITEM} text-ink`} aria-current="true">
          <Avatar src={session.user.avatar_url} size={18} />
          <span className="min-w-0 flex-1 truncate">{session.user.login}</span>
          <Check className="size-3.5 text-accent" aria-label="in use" />
        </li>
        {others.map((o) => (
          <li key={o.user.id}>
            <form action={`${BASE_PATH}/auth/switch`} method="post">
              <input type="hidden" name="to" value={o.user.id} />
              <input type="hidden" name="next" value="/" />
              <button type="submit" className={ITEM} title={`Switch to ${o.user.login}`}>
                <Avatar src={o.user.avatar_url} size={18} />
                <span className="min-w-0 flex-1 truncate">{o.user.login}</span>
                <span className="text-xs text-grey">switch</span>
              </button>
            </form>
          </li>
        ))}
      </ul>
      <div className="mt-1 border-t px-1 pt-1">
        {others.length < MAX_ACCOUNTS - 1 && (
          <a href={`${BASE_PATH}/auth/login?add=1`} className={MENU_ITEM}>
            <UserPlus className="size-3.5 text-grey" aria-hidden />
            Add another account
          </a>
        )}
        <form action={`${BASE_PATH}/auth/logout`} method="post">
          <button type="submit" className={ITEM}>
            <LogOut className="size-3.5 text-grey" aria-hidden />
            Sign out {session.user.login}
          </button>
        </form>
        {others.length > 0 && (
          <form action={`${BASE_PATH}/auth/logout`} method="post">
            <input type="hidden" name="all" value="1" />
            <button type="submit" className={ITEM}>
              <LogOut className="size-3.5 text-grey" aria-hidden />
              Sign out of all accounts
            </button>
          </form>
        )}
      </div>
    </>
  );
}

function PlanBadge({ plan }: { plan: Plan["plan"] }) {
  return (
    <Tag tone={plan === "pro" ? "pro" : "neutral"} title={`This account is on the ${PLAN_LABEL[plan]} plan`}>
      {PLAN_LABEL[plan]}
    </Tag>
  );
}

/** The account: who and which plan in the bar; other accounts, the plan switch and sign-out in its menu. */
function AccountMenu({
  session,
  others,
  current,
  plan,
}: {
  session: Session;
  others: Session[];
  current: Installation;
  plan?: Plan["plan"];
}) {
  const same = current.account_login === session.user.login;
  return (
    <Menu
      label={`Account ${current.account_login}`}
      summary={
        <span className="flex min-w-0 items-center gap-2">
          <AccountAvatar src={current.avatar_url} artKey={current.account_login} size={24} />
          <span className="max-w-[10rem] truncate text-ui font-medium text-ink">{current.account_login}</span>
          {plan && <PlanBadge plan={plan} />}
        </span>
      }
    >
      <p className="px-3 pb-1.5 pt-1 text-xs text-grey">{same ? "Personal account" : `Signed in as ${session.user.login}`}</p>
      <ul className="border-t px-1 pt-1">
        {session.installations.map((i) => (
          <li key={i.id}>
            <Link
              href={`/i/${i.id}`}
              aria-current={current.id === i.id ? "page" : undefined}
              className={`${MENU_ITEM} aria-[current=page]:text-ink`}
            >
              <AccountAvatar src={i.avatar_url} artKey={i.account_login} size={18} />
              <span className="min-w-0 flex-1 truncate">{i.account_login}</span>
              {current.id === i.id ? (
                <Check className="size-3.5 text-accent" aria-label="current" />
              ) : (
                <span className="text-xs text-grey">{i.account_type === "User" ? "user" : "org"}</span>
              )}
            </Link>
          </li>
        ))}
      </ul>
      <div className="mt-1 border-t px-3 py-2.5">
        <p className="text-xs text-grey">Plan · test only, no billing</p>
        <form action={setPlan} className={`${SEGMENTED} mt-1.5 grid grid-cols-2`}>
          <input type="hidden" name="tenant" value={current.id} />
          <input type="hidden" name="back" value={`/i/${current.id}`} />
          {(["free", "pro"] as const).map((p) => (
            <button
              key={p}
              type="submit"
              name="plan"
              value={p}
              aria-pressed={plan === p}
              className={SEGMENT}
            >
              {PLAN_LABEL[p]}
            </button>
          ))}
        </form>
        <p className="mt-1.5 text-xs text-grey">
          {plan === "pro" ? "All repos ranked, per-repo models." : "5 repos ranked, global model."}
        </p>
      </div>
      <div className="border-t px-1 pt-1">
        <Link href={`/i/${current.id}/settings`} className={MENU_ITEM}>
          <Settings className="size-3.5 text-grey" aria-hidden />
          Settings
        </Link>
        <a href={`${BASE_PATH}/auth/refresh?next=/`} className={MENU_ITEM}>
          <RefreshCw className="size-3.5 text-grey" aria-hidden />
          Refresh accounts
        </a>
      </div>
      <div className="mt-1 border-t pt-1">
        <SignedIn session={session} others={others} />
      </div>
    </Menu>
  );
}
