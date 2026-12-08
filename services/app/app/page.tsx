import Link from "next/link";
import { redirect } from "next/navigation";
import { Mark } from "@/components/mark";
import { Shell } from "@/components/shell";
import { AccountAvatar, ButtonLink, LINK, Notice } from "@/components/ui";
import { BASE_PATH, getJar } from "@/lib/auth";
import { activeAccount, otherAccounts } from "@/lib/session";
import { config, installUrl, missingConfig } from "@/lib/github";

const ERRORS: Record<string, string> = {
  state: "The sign-in took too long or came from another tab. Try again.",
  github: "GitHub did not complete the sign-in. Try again.",
  config: "The dashboard is not configured for GitHub sign-in yet.",
};

export default async function Home({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const { error } = await searchParams;
  const jar = await getJar();
  const session = activeAccount(jar);
  const c = config();
  const install = installUrl(c);

  if (!session) {
    const missing = missingConfig(c);
    return (
      <div className="flex min-h-screen items-center justify-center px-4">
        <div className="w-full max-w-sm">
          <div className="mb-8 flex items-center gap-2.5">
            <Mark aria-hidden className="h-5 w-auto" />
            <span className="text-lg font-semibold tracking-tight">Riffle</span>
          </div>
          <h1 className="text-2xl font-semibold tracking-tight">Review what matters first</h1>
          <p className="mt-2 text-sm leading-6 text-nickel">
            Sign in with GitHub to see your pull request queue, ranked by Riffle for each account where the App is
            installed.
          </p>
          {error && ERRORS[error] && (
            <p role="alert" className="mt-5 rounded-lg border border-alert/30 bg-alert-wash px-3 py-2 text-sm text-alert">
              {ERRORS[error]}
            </p>
          )}
          {missing.length > 0 ? (
            <p className="mt-6 rounded-lg border bg-surface px-3 py-2 text-sm text-nickel">
              Missing settings: <code className="font-mono text-ui">{missing.join(", ")}</code>. See
              services/app/README.md.
            </p>
          ) : (
            <div className="mt-6">
              <ButtonLink href={`${BASE_PATH}/auth/login`} primary>
                Sign in with GitHub
              </ButtonLink>
            </div>
          )}
        </div>
      </div>
    );
  }

  if (session.installations.length === 1) redirect(`/i/${session.installations[0].id}`);

  return (
    <Shell session={session} others={otherAccounts(jar, session)}>
      {session.installations.length === 0 ? (
        <div className="max-w-xl space-y-4">
          <h1 className="text-2xl font-semibold tracking-tight">Install Riffle to get started</h1>
          <Notice title="No account of yours has the Riffle App installed">
            <p>
              Install it on your user or an organisation and choose its repositories. Riffle then ranks each pull
              request as it is opened or pushed.
            </p>
            <p>If someone in your organisation installed it already, ask them to give you access, then refresh.</p>
          </Notice>
          <div className="flex gap-2">
            {install && (
              <ButtonLink href={install} primary>
                Install the App
              </ButtonLink>
            )}
            <ButtonLink href={`${BASE_PATH}/auth/refresh?next=/`}>Refresh</ButtonLink>
          </div>
        </div>
      ) : (
        <div className="max-w-xl">
          <h1 className="text-2xl font-semibold tracking-tight">Choose an account</h1>
          <ul className="mt-4 divide-y rounded-lg border bg-surface">
            {session.installations.map((i) => (
              <li key={i.id}>
                <Link href={`/i/${i.id}`} className="flex items-center justify-between gap-3 px-4 py-3 text-sm hover:bg-wash">
                  <span className="flex min-w-0 items-center gap-2.5">
                    <AccountAvatar src={i.avatar_url} artKey={i.account_login} size={22} />
                    <span className="truncate font-medium">{i.account_login}</span>
                  </span>
                  <span className="text-ui text-grey">{i.account_type === "User" ? "User" : "Organisation"}</span>
                </Link>
              </li>
            ))}
          </ul>
          {install && (
            <p className="mt-4 text-sm text-nickel">
              Missing one?{" "}
              <a href={install} className={LINK}>
                Install the App on another account
              </a>
              .
            </p>
          )}
        </div>
      )}
    </Shell>
  );
}
