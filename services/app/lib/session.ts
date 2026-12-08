// The session cookie, sealed with AES-256-GCM under a key derived from SESSION_KEY. It holds each signed-in
// user's GitHub token, so it is encrypted, not only signed.
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "riffle_session";
export const STATE_COOKIE = "riffle_oauth_state";
/** GitHub App user tokens expire after 8 hours; the session does too. */
export const SESSION_SECONDS = 8 * 60 * 60;
/**
 * Bumped when what a session may hold changes; a cookie sealed under another version is refused, so its holder
 * signs in again. 2: several accounts per browser (Jar), and installations are only the user's own account and orgs
 * they belong to (ownInstallations).
 */
export const SESSION_VERSION = 2;

export interface Installation {
  /** The installation id: the tenant_id everywhere in Riffle. */
  id: string;
  account_login: string;
  account_type: "Organization" | "User";
  avatar_url?: string;
}

export interface Session {
  user: { id: number; login: string; avatar_url?: string };
  token: string;
  installations: Installation[];
  /** Unix seconds. */
  expires: number;
}

function key(secret: string): Buffer {
  if (!secret || secret.length < 32) throw new Error("SESSION_KEY must be at least 32 characters");
  return createHash("sha256").update(`riffle-dashboard-session\0${secret}`).digest();
}

/**
 * The cookie: every GitHub account signed in on this browser (each with its own token and installations) and the
 * one in use. Switching changes only `active`; an account sees nothing of another's installations.
 */
export interface Jar {
  /** The user id of the account in use. */
  active: number;
  accounts: Session[];
}

/** At most this many accounts at once; the cookie must stay under the browser's 4 KB. */
export const MAX_ACCOUNTS = 5;
/** Sealed cookies longer than this drop their oldest other account (browsers refuse cookies over ~4096 bytes). */
export const MAX_COOKIE = 3800;

export function seal(jar: Jar, secret: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key(secret), iv);
  const body = Buffer.concat([c.update(JSON.stringify({ ...jar, v: SESSION_VERSION }), "utf8"), c.final()]);
  return [iv, c.getAuthTag(), body].map((b) => b.toString("base64url")).join(".");
}

/**
 * The jar, or null if the cookie is missing, tampered with, sealed with another key or version, or every account in
 * it has expired. Expired accounts are dropped; if the active one was, the next remaining one is active.
 */
export function unseal(value: string | undefined, secret: string, now = Date.now()): Jar | null {
  if (!value) return null;
  const parts = value.split(".");
  if (parts.length !== 3) return null;
  try {
    const [iv, tag, body] = parts.map((p) => Buffer.from(p, "base64url"));
    const d = createDecipheriv("aes-256-gcm", key(secret), iv);
    d.setAuthTag(tag);
    const { v, ...j } = JSON.parse(Buffer.concat([d.update(body), d.final()]).toString("utf8")) as Jar & { v?: number };
    if (v !== SESSION_VERSION || !Array.isArray(j.accounts)) return null;
    const accounts = j.accounts.filter((a) => a.expires * 1000 > now);
    if (accounts.length === 0) return null;
    return { active: accounts.some((a) => a.user.id === j.active) ? j.active : accounts[0].user.id, accounts };
  } catch {
    return null;
  }
}

/** The signed-in accounts other than this one. */
export function otherAccounts(jar: Jar | null, s: Session | null): Session[] {
  return (jar?.accounts ?? []).filter((a) => a.user.id !== s?.user.id);
}

/** The account in use. */
export function activeAccount(jar: Jar | null): Session | null {
  return jar?.accounts.find((a) => a.user.id === jar.active) ?? null;
}

/** The jar with this account signed in (replacing an older sign-in of the same user) and in use; newest first. */
export function addAccount(jar: Jar | null, s: Session): Jar {
  const others = (jar?.accounts ?? []).filter((a) => a.user.id !== s.user.id);
  return { active: s.user.id, accounts: [s, ...others].slice(0, MAX_ACCOUNTS) };
}

/** The jar with the active account's sign-in replaced (its installations listed again). */
export function replaceActive(jar: Jar, s: Session): Jar {
  return { ...jar, accounts: jar.accounts.map((a) => (a.user.id === jar.active ? s : a)) };
}

/** The jar using another signed-in account; null if that user is not signed in here. */
export function switchTo(jar: Jar | null, userId: number): Jar | null {
  return jar && jar.accounts.some((a) => a.user.id === userId) ? { ...jar, active: userId } : null;
}

/** The jar without the active account, the next one in use; null when it was the last. */
export function signOutActive(jar: Jar | null): Jar | null {
  const rest = (jar?.accounts ?? []).filter((a) => a.user.id !== jar?.active);
  return rest.length ? { active: rest[0].user.id, accounts: rest } : null;
}

/** Seal, dropping the oldest accounts that are not in use until the cookie fits. */
export function sealFitting(jar: Jar, secret: string): string {
  let j = jar;
  let out = seal(j, secret);
  while (out.length > MAX_COOKIE && j.accounts.length > 1) {
    const drop = [...j.accounts].reverse().find((a) => a.user.id !== j.active);
    if (!drop) break;
    j = { ...j, accounts: j.accounts.filter((a) => a !== drop) };
    out = seal(j, secret);
  }
  return out;
}

export function canSee(session: Session | null, tenantId: string): Installation | undefined {
  return session?.installations.find((i) => i.id === tenantId);
}

/** Only paths inside the dashboard: "/i/123", never "//evil.example", "/\evil" or a full URL. */
export function safeNext(next: string | null | undefined): string {
  return next && /^\/(?![/\\])[A-Za-z0-9/_.\-?=&%]*$/.test(next) ? next : "/";
}

export function newState(): string {
  return randomBytes(24).toString("base64url");
}

export function sameState(a: string | undefined | null, b: string | undefined | null): boolean {
  if (!a || !b) return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
