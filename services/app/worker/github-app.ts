// The worker's GitHub App client: an app JWT, installation tokens (contents: read only) and one file read.
import { createSign } from "node:crypto";

type Fetch = typeof fetch;

export interface AppConfig {
  appId: string;
  privateKey: string;
  apiUrl: string;
}

/** The App's credentials from the environment; null when they are not set (files are then not read). */
export function appConfig(env: NodeJS.ProcessEnv = process.env): AppConfig | null {
  const appId = env.GITHUB_APP_ID ?? "";
  const privateKey = (env.GITHUB_APP_PRIVATE_KEY ?? "").replace(/\\n/g, "\n");
  if (!appId || !privateKey) return null;
  return { appId, privateKey, apiUrl: (env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/+$/, "") };
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

export function appJwt(c: AppConfig, nowSeconds = Math.floor(Date.now() / 1000)): string {
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: c.appId }));
  const sig = createSign("RSA-SHA256").update(`${head}.${body}`).sign(c.privateKey);
  return `${head}.${body}.${b64url(sig)}`;
}

/** Retry the message later: GitHub is down or rate limited. */
export class Transient extends Error {}

export type FileRead = { status: "found"; text: string; sha: string } | { status: "missing"; why: string };

export class GitHubApp {
  private tokens = new Map<string, { value: string; until: number }>();

  constructor(
    private readonly c: AppConfig,
    private readonly f: Fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  private headers(token: string): Record<string, string> {
    return {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "riffle-worker",
    };
  }

  private async token(installation: string): Promise<string> {
    const hit = this.tokens.get(installation);
    if (hit && hit.until > this.now()) return hit.value;
    const r = await this.f(`${this.c.apiUrl}/app/installations/${installation}/access_tokens`, {
      method: "POST",
      headers: { ...this.headers(appJwt(this.c, Math.floor(this.now() / 1000))), "Content-Type": "application/json" },
      body: JSON.stringify({ permissions: { contents: "read" } }),
    });
    if (!r.ok) throw new Transient(`installation token: ${r.status}`);
    const t = (await r.json()) as { token: string; expires_at: string };
    this.tokens.set(installation, { value: t.token, until: Date.parse(t.expires_at) - 5 * 60_000 });
    return t.token;
  }

  /** A file on a ref (default: the default branch). 404, no access or an empty repo is "missing". */
  async readFile(installation: string, repo: string, path: string, ref?: string): Promise<FileRead> {
    const q = ref ? `?ref=${encodeURIComponent(ref)}` : "";
    const url = `${this.c.apiUrl}/repos/${repo}/contents/${path}${q}`;
    const r = await this.f(url, { headers: this.headers(await this.token(installation)) });
    if (r.status === 404 || r.status === 409 || r.status === 451) return { status: "missing", why: String(r.status) };
    if (r.status === 403 || r.status === 429) {
      if (r.status === 429 || r.headers.get("x-ratelimit-remaining") === "0" || r.headers.get("retry-after"))
        throw new Transient(`rate limited reading ${repo}`);
      return { status: "missing", why: "no access" };
    }
    if (r.status === 401) this.tokens.delete(installation);
    if (!r.ok) throw new Transient(`GitHub ${repo}/${path}: ${r.status}`);
    const body = (await r.json()) as { type?: string; sha?: string; content?: string; encoding?: string };
    if (body.type !== "file" || typeof body.sha !== "string") return { status: "missing", why: "not a file" };
    const text = body.encoding === "base64" ? Buffer.from(body.content ?? "", "base64").toString("utf8") : (body.content ?? "");
    return { status: "found", text, sha: body.sha };
  }
}
