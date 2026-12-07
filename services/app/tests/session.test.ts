import { describe, expect, test } from "bun:test";
import { canSee, safeNext, sameState, seal, unseal, type Session } from "../lib/session";
import { authorizeUrl, config, manageUrl, userInstallations } from "../lib/github";

const KEY = "k".repeat(40);
const session: Session = {
  user: { id: 1, login: "octocat" },
  token: "ghu_secret",
  installations: [{ id: "48213", account_login: "acme-corp", account_type: "Organization" }],
  expires: Math.floor(Date.now() / 1000) + 3600,
};

describe("session cookie", () => {
  test("round-trips, and the token is not readable in the cookie", () => {
    const c = seal(session, KEY);
    expect(c).not.toContain("ghu_secret");
    expect(Buffer.from(c.split(".")[2], "base64url").toString()).not.toContain("ghu_secret");
    expect(unseal(c, KEY)).toEqual(session);
  });

  test("tampered, foreign-key, malformed and expired cookies are refused", () => {
    const c = seal(session, KEY);
    const [iv, tag, body] = c.split(".");
    const flipped = Buffer.from(body, "base64url");
    flipped[0] ^= 1;
    expect(unseal(`${iv}.${tag}.${flipped.toString("base64url")}`, KEY)).toBeNull();
    expect(unseal(c, "x".repeat(40))).toBeNull();
    expect(unseal("nonsense", KEY)).toBeNull();
    expect(unseal(undefined, KEY)).toBeNull();
    expect(unseal(seal({ ...session, expires: 1 }, KEY), KEY)).toBeNull();
  });

  test("a short key is refused", () => {
    expect(() => seal(session, "short")).toThrow("SESSION_KEY");
  });

  test("a user sees only their installations", () => {
    expect(canSee(session, "48213")?.account_login).toBe("acme-corp");
    expect(canSee(session, "99")).toBeUndefined();
    expect(canSee(null, "48213")).toBeUndefined();
  });

  test("OAuth state comparison", () => {
    expect(sameState("abc", "abc")).toBe(true);
    expect(sameState("abc", "abd")).toBe(false);
    expect(sameState(null, "abc")).toBe(false);
    expect(sameState(undefined, undefined)).toBe(false);
  });

  test("redirects stay inside the dashboard", () => {
    expect(safeNext("/i/48213?welcome=1")).toBe("/i/48213?welcome=1");
    for (const bad of ["//evil.example", "/\\evil.example", "https://evil.example", "evil", "", null, "/a b"]) {
      expect(safeNext(bad)).toBe("/");
    }
  });
});

describe("GitHub", () => {
  const c = { ...config({} as unknown as NodeJS.ProcessEnv), clientId: "Iv1.abc", baseUrl: "https://riffle.example/app" };

  test("the authorize URL carries the client id, callback and state", () => {
    const u = new URL(authorizeUrl(c, "st"));
    expect(u.origin + u.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(u.searchParams.get("client_id")).toBe("Iv1.abc");
    expect(u.searchParams.get("redirect_uri")).toBe("https://riffle.example/app/auth/callback");
    expect(u.searchParams.get("state")).toBe("st");
  });

  test("installations are listed across pages, ids as strings", async () => {
    const page = (from: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({
        id: from + i,
        account: { login: `org${String(from + i).padStart(4, "0")}`, type: i === 0 ? "User" : "Organization" },
      }));
    const seen: string[] = [];
    const f = (async (url: string, init: RequestInit) => {
      seen.push(url);
      expect((init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
      const p = Number(new URL(url).searchParams.get("page"));
      const body = p === 1 ? page(1, 100) : page(101, 3);
      return new Response(JSON.stringify({ total_count: 103, installations: body }));
    }) as unknown as typeof fetch;
    const got = await userInstallations(c, "tok", f);
    expect(seen).toHaveLength(2);
    expect(got).toHaveLength(103);
    expect(got[0]).toMatchObject({ id: "1", account_type: "User" });
    expect(typeof got[50].id).toBe("string");
  });
});

describe("manage repositories link", () => {
  const org = { id: "48213", account_login: "acme-corp", account_type: "Organization" as const };
  const user = { id: "7", account_login: "octocat", account_type: "User" as const };

  test("goes to the App's install page, which works for org members who are not owners", () => {
    const c = config({ GITHUB_APP_SLUG: "riffle-acme" } as unknown as NodeJS.ProcessEnv);
    expect(manageUrl(c, org)).toBe("https://github.com/apps/riffle-acme/installations/new");
    expect(manageUrl(c, user)).toBe("https://github.com/apps/riffle-acme/installations/new");
  });

  test("honours GitHub Enterprise's URL", () => {
    const c = config({ GITHUB_APP_SLUG: "riffle", GITHUB_URL: "https://ghe.example.com/" } as unknown as NodeJS.ProcessEnv);
    expect(manageUrl(c, org)).toBe("https://ghe.example.com/apps/riffle/installations/new");
  });

  test("without a slug, falls back to the installation's settings page", () => {
    const c = config({} as unknown as NodeJS.ProcessEnv);
    expect(manageUrl(c, org)).toBe("https://github.com/organizations/acme-corp/settings/installations/48213");
    expect(manageUrl(c, user)).toBe("https://github.com/settings/installations/7");
  });
});
