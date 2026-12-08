// Session helpers for Server Components and Route Handlers.
import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { config } from "./github";
import { isTenantId } from "./db";
import {
  activeAccount,
  canSee,
  safeNext,
  SESSION_COOKIE,
  SESSION_SECONDS,
  sealFitting,
  unseal,
  type Installation,
  type Jar,
  type Session,
} from "./session";

import { BASE_PATH } from "./base-path";
export { BASE_PATH };

/** Every account signed in on this browser, or null. */
export async function getJar(): Promise<Jar | null> {
  const key = config().sessionKey;
  if (!key) return null;
  return unseal((await cookies()).get(SESSION_COOKIE)?.value, key);
}

/** The account in use. */
export async function getSession(): Promise<Session | null> {
  return activeAccount(await getJar());
}

/** The signed-in user and the installation they asked for; 404 for any other id, so real ids are not revealed. */
export async function requireInstallation(tenantId: string): Promise<{ session: Session; installation: Installation }> {
  const session = await getSession();
  if (!session) redirect("/");
  const installation = isTenantId(tenantId) ? canSee(session, tenantId) : undefined;
  if (!installation) notFound();
  return { session, installation };
}

/** Cookie options: scoped to the dashboard's path; Secure when the public address is https. */
export function cookieOptions(maxAge = SESSION_SECONDS) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: config().baseUrl.startsWith("https://"),
    path: BASE_PATH,
    maxAge,
  };
}

/** Seconds until the last account in the jar expires: the cookie's max-age. */
export function jarMaxAge(j: Jar, now = Date.now()): number {
  return Math.max(0, Math.max(...j.accounts.map((a) => a.expires)) - Math.floor(now / 1000));
}

export function sealJar(j: Jar): string {
  return sealFitting(j, config().sessionKey);
}

export { safeNext };

/** An absolute redirect to a dashboard path, built from the public address (the pod sits behind a load balancer). */
export function absolute(path: string): string {
  return `${config().baseUrl}${safeNext(path)}`;
}
