// GitHub sign-in (the App's user-to-server OAuth) and the user's installations: the tenants they may see.
import type { Installation } from "./session";

export interface Config {
  clientId: string;
  clientSecret: string;
  /** Public address of the dashboard including the base path, e.g. https://riffle.example.com/app. */
  baseUrl: string;
  /** The App's URL name (github.com/apps/<slug>), for the install link. */
  appSlug: string;
  githubUrl: string;
  apiUrl: string;
  sessionKey: string;
}

export function config(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    clientId: env.GITHUB_CLIENT_ID ?? "",
    clientSecret: env.GITHUB_CLIENT_SECRET ?? "",
    // Required in production (the OAuth callback is built from it); `next dev` defaults to localhost.
    baseUrl: (env.APP_BASE_URL || (env.NODE_ENV === "production" ? "" : "http://localhost:3000/app")).replace(/\/+$/, ""),
    appSlug: env.GITHUB_APP_SLUG ?? "",
    githubUrl: (env.GITHUB_URL ?? "https://github.com").replace(/\/+$/, ""),
    apiUrl: (env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/+$/, ""),
    sessionKey: env.SESSION_KEY ?? "",
  };
}

export function missingConfig(c: Config): string[] {
  const out: string[] = [];
  if (!c.clientId) out.push("GITHUB_CLIENT_ID");
  if (!c.clientSecret) out.push("GITHUB_CLIENT_SECRET");
  if (c.sessionKey.length < 32) out.push("SESSION_KEY");
  if (!c.baseUrl) out.push("APP_BASE_URL");
  return out;
}

export function installUrl(c: Config): string | null {
  return c.appSlug ? `${c.githubUrl}/apps/${encodeURIComponent(c.appSlug)}/installations/new` : null;
}

/**
 * Where to send someone to change the App's repositories on GitHub. The App's install page shows "Configure" to
 * anyone who can administer the installation and "request access" to everyone else, whereas the installation's
 * settings page (settings/installations/<id>, or the organisation's) is a 404 for an org member who is not an
 * owner. That settings page is used only when no App slug is configured.
 */
export function manageUrl(
  c: Config,
  installation: { id: string; account_login: string; account_type: string },
): string {
  const install = installUrl(c);
  if (install) return install;
  const owner =
    installation.account_type === "User"
      ? "settings"
      : `organizations/${encodeURIComponent(installation.account_login)}/settings`;
  return `${c.githubUrl}/${owner}/installations/${encodeURIComponent(installation.id)}`;
}

/** `selectAccount`: GitHub shows its account picker instead of using the account signed in on github.com. */
export function authorizeUrl(c: Config, state: string, opts: { selectAccount?: boolean } = {}): string {
  const u = new URL(`${c.githubUrl}/login/oauth/authorize`);
  u.searchParams.set("client_id", c.clientId);
  u.searchParams.set("redirect_uri", `${c.baseUrl}/auth/callback`);
  u.searchParams.set("state", state);
  if (opts.selectAccount) u.searchParams.set("prompt", "select_account");
  return u.toString();
}

type Fetch = typeof fetch;

async function api<T>(c: Config, token: string, path: string, f: Fetch): Promise<T> {
  const r = await f(`${c.apiUrl}${path}`, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "riffle-dashboard",
    },
    cache: "no-store",
  });
  if (!r.ok) throw new Error(`GitHub ${path}: ${r.status}`);
  return (await r.json()) as T;
}

export async function exchangeCode(c: Config, code: string, f: Fetch = fetch): Promise<string> {
  const r = await f(`${c.githubUrl}/login/oauth/access_token`, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: c.clientId,
      client_secret: c.clientSecret,
      code,
      redirect_uri: `${c.baseUrl}/auth/callback`,
    }),
    cache: "no-store",
  });
  const body = (await r.json().catch(() => ({}))) as { access_token?: string; error?: string };
  if (!r.ok || !body.access_token) throw new Error(`GitHub token exchange failed: ${body.error ?? r.status}`);
  return body.access_token;
}

export async function currentUser(c: Config, token: string, f: Fetch = fetch) {
  const u = await api<{ id: number; login: string; avatar_url?: string }>(c, token, "/user", f);
  return { id: u.id, login: u.login, avatar_url: u.avatar_url };
}

interface RawInstallation {
  id: number;
  account: { login: string; type: string; avatar_url?: string } | null;
}

/** GET /user/installations, every page (100 per page, at most 10 pages). */
export async function userInstallations(c: Config, token: string, f: Fetch = fetch): Promise<Installation[]> {
  const out: Installation[] = [];
  for (let page = 1; page <= 10; page++) {
    const r = await api<{ total_count: number; installations: RawInstallation[] }>(
      c,
      token,
      `/user/installations?per_page=100&page=${page}`,
      f,
    );
    for (const i of r.installations) {
      out.push({
        id: String(i.id),
        account_login: i.account?.login ?? `installation ${i.id}`,
        account_type: i.account?.type === "User" ? "User" : "Organization",
        avatar_url: i.account?.avatar_url,
      });
    }
    if (r.installations.length < 100 || out.length >= r.total_count) break;
  }
  return out.sort((a, b) => a.account_login.localeCompare(b.account_login));
}

/**
 * The installations this user may open: a personal account's own installation, and those of orgs they are an
 * active member of. GitHub's list also has every installation where the user can merely access a repository
 * (a collaborator on someone else's repo, an outside collaborator on an org's); those are dropped, so another
 * person's account never shows. A membership GitHub does not confirm (error, 404, pending) is not shown.
 */
export async function ownInstallations(c: Config, token: string, login: string, f: Fetch = fetch): Promise<Installation[]> {
  const all = await userInstallations(c, token, f);
  const keep = await Promise.all(
    all.map((i) =>
      i.account_type === "User" ? i.account_login.toLowerCase() === login.toLowerCase() : orgMember(c, token, i.account_login, f),
    ),
  );
  return all.filter((_, k) => keep[k]);
}

/** Whether the user is an active member (any role) of the org, asked of GitHub; any failure is no. */
export async function orgMember(c: Config, token: string, org: string, f: Fetch = fetch): Promise<boolean> {
  try {
    const m = await api<{ state?: string }>(c, token, `/user/memberships/orgs/${encodeURIComponent(org)}`, f);
    return m.state === "active";
  } catch {
    return false;
  }
}
