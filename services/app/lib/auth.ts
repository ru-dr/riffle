// Session helpers for Server Components and Route Handlers.
import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { config } from "./github";
import { isTenantId } from "./db";
import {
  canSee,
  safeNext,
  SESSION_COOKIE,
  SESSION_SECONDS,
  seal,
  unseal,
  type Installation,
  type Session,
} from "./session";

import { BASE_PATH } from "./base-path";
export { BASE_PATH };

export async function getSession(): Promise<Session | null> {
  const key = config().sessionKey;
  if (!key) return null;
  return unseal((await cookies()).get(SESSION_COOKIE)?.value, key);
}

/**
 * The signed-in user and the installation they asked for. Not signed in: to the sign-in page.
 * Not one of their installations: 404, the same answer as for one that does not exist, so the page
 * does not reveal which installation ids are real.
 */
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

export function sealSession(s: Session): string {
  return seal(s, config().sessionKey);
}

export { safeNext };

/** An absolute redirect to a dashboard path, built from the public address (the pod sits behind a load balancer). */
export function absolute(path: string): string {
  return `${config().baseUrl}${safeNext(path)}`;
}
