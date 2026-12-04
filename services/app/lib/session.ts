// The session cookie: the signed-in GitHub user and the installations they may see, sealed with
// AES-256-GCM under a key derived from SESSION_KEY (Secret Manager riffle-staging-dashboard-session-key,
// in the app-dashboard-secrets Secret). GCM authenticates as well as encrypts, so the cookie can be
// neither read nor changed by the browser; it is also httpOnly. It holds the user's GitHub token
// (to list their installations again), which is why it is encrypted and not only signed.
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "riffle_session";
export const STATE_COOKIE = "riffle_oauth_state";
/** GitHub App user tokens expire after 8 hours; the session does too. */
export const SESSION_SECONDS = 8 * 60 * 60;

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

export function seal(session: Session, secret: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key(secret), iv);
  const body = Buffer.concat([c.update(JSON.stringify(session), "utf8"), c.final()]);
  return [iv, c.getAuthTag(), body].map((b) => b.toString("base64url")).join(".");
}

/** The session, or null if the cookie is missing, tampered with, sealed with another key or expired. */
export function unseal(value: string | undefined, secret: string, now = Date.now()): Session | null {
  if (!value) return null;
  const parts = value.split(".");
  if (parts.length !== 3) return null;
  try {
    const [iv, tag, body] = parts.map((p) => Buffer.from(p, "base64url"));
    const d = createDecipheriv("aes-256-gcm", key(secret), iv);
    d.setAuthTag(tag);
    const s = JSON.parse(Buffer.concat([d.update(body), d.final()]).toString("utf8")) as Session;
    return s.expires * 1000 > now ? s : null;
  } catch {
    return null;
  }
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
