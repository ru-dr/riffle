import { describe, expect, test } from "bun:test";
import {
  activeAccount,
  addAccount,
  canSee,
  MAX_ACCOUNTS,
  MAX_COOKIE,
  otherAccounts,
  safeNext,
  sameState,
  seal,
  sealFitting,
  signOutActive,
  switchTo,
  unseal,
  type Jar,
  type Session,
} from "../lib/session";
import { authorizeUrl, config, manageUrl, ownInstallations, userInstallations } from "../lib/github";

const KEY = "k".repeat(40);
const session: Session = {
  user: { id: 1, login: "octocat" },
  token: "ghu_secret",
  installations: [{ id: "48213", account_login: "acme-corp", account_type: "Organization" }],
  expires: Math.floor(Date.now() / 1000) + 3600,
};

const jar = (...accounts: Session[]): Jar => ({ active: accounts[0].user.id, accounts });
const friend: Session = {
  user: { id: 2, login: "friend" },
  token: "ghu_friend",
  installations: [{ id: "777", account_login: "friend", account_type: "User" }],
  expires: Math.floor(Date.now() / 1000) + 7200,
};

describe("session cookie", () => {
  test("round-trips, and the token is not readable in the cookie", () => {
    const c = seal(jar(session), KEY);
    expect(c).not.toContain("ghu_secret");
    expect(Buffer.from(c.split(".")[2], "base64url").toString()).not.toContain("ghu_secret");
    expect(unseal(c, KEY)).toEqual(jar(session));
  });

  test("tampered, foreign-key, malformed and expired cookies are refused", () => {
    const c = seal(jar(session), KEY);
    const [iv, tag, body] = c.split(".");
    const flipped = Buffer.from(body, "base64url");
    flipped[0] ^= 1;
    expect(unseal(`${iv}.${tag}.${flipped.toString("base64url")}`, KEY)).toBeNull();
    expect(unseal(c, "x".repeat(40))).toBeNull();
    expect(unseal("nonsense", KEY)).toBeNull();
    expect(unseal(undefined, KEY)).toBeNull();
    expect(unseal(seal(jar({ ...session, expires: 1 }), KEY), KEY)).toBeNull();
  });

  test("a short key is refused", () => {
    expect(() => seal(jar(session), "short")).toThrow("SESSION_KEY");
  });

  test("a cookie sealed before the session version is refused, so its holder signs in again", () => {
    const old = (body: object) => {
      // Seal by hand the way version 1 did: one session's JSON with no "v".
      const { createCipheriv, createHash, randomBytes } = require("node:crypto");
      const k = createHash("sha256").update(`riffle-dashboard-session\0${KEY}`).digest();
      const iv = randomBytes(12);
      const ci = createCipheriv("aes-256-gcm", k, iv);
      const b = Buffer.concat([ci.update(JSON.stringify(body), "utf8"), ci.final()]);
      return [iv, ci.getAuthTag(), b].map((x: Buffer) => x.toString("base64url")).join(".");
    };
    expect(unseal(old(session), KEY)).toBeNull();
    expect(unseal(old({ ...session, v: 1 }), KEY)).toBeNull();
    expect(unseal(old({ ...jar(session), v: 1 }), KEY)).toBeNull();
  });
});

describe("several accounts on one browser", () => {
  test("adding an account puts it in use and keeps the other; each keeps only its own installations", () => {
    const j = addAccount(addAccount(null, session), friend);
    expect(activeAccount(j)?.user.login).toBe("friend");
    expect(otherAccounts(j, activeAccount(j)).map((a) => a.user.login)).toEqual(["octocat"]);
    expect(canSee(activeAccount(j), "48213")).toBeUndefined(); // friend cannot open octocat's installation
    expect(canSee(activeAccount(switchTo(j, 1)), "48213")?.account_login).toBe("acme-corp");
  });

  test("signing in again as the same user replaces that account instead of adding a second", () => {
    const j = addAccount(addAccount(null, session), { ...session, token: "ghu_new" });
    expect(j.accounts).toHaveLength(1);
    expect(j.accounts[0].token).toBe("ghu_new");
  });

  test("at most MAX_ACCOUNTS; the oldest goes", () => {
    let j: Jar | null = null;
    for (let i = 1; i <= MAX_ACCOUNTS + 2; i++) j = addAccount(j, { ...session, user: { id: i, login: `u${i}` } });
    expect(j?.accounts).toHaveLength(MAX_ACCOUNTS);
    expect(j?.accounts.some((a) => a.user.id === 1)).toBe(false);
  });

  test("switching only to an account signed in here", () => {
    const j = addAccount(addAccount(null, session), friend);
    expect(switchTo(j, 1)?.active).toBe(1);
    expect(switchTo(j, 99)).toBeNull();
    expect(switchTo(null, 1)).toBeNull();
  });

  test("signing out leaves the other account in use; the last one empties the jar", () => {
    const j = addAccount(addAccount(null, session), friend);
    const rest = signOutActive(j);
    expect(rest?.accounts.map((a) => a.user.login)).toEqual(["octocat"]);
    expect(rest?.active).toBe(1);
    expect(signOutActive(rest)).toBeNull();
  });

  test("an expired account is dropped; if it was in use, the next one is", () => {
    const j = { active: 2, accounts: [{ ...friend, expires: 1 }, session] };
    const back = unseal(seal(j, KEY), KEY);
    expect(back?.accounts.map((a) => a.user.login)).toEqual(["octocat"]);
    expect(back?.active).toBe(1);
  });

  test("a cookie too big drops the oldest accounts not in use until it fits", () => {
    const many = Array.from({ length: 15 }, (_, i) => ({ id: String(1000 + i), account_login: `org-${i}-${"x".repeat(30)}`, account_type: "Organization" as const }));
    const big = (id: number): Session => ({ ...session, user: { id, login: `u${id}` }, installations: many });
    const j = { active: 3, accounts: [big(3), big(2), big(1)] };
    const c = sealFitting(j, KEY);
    expect(c.length).toBeLessThanOrEqual(MAX_COOKIE);
    const back = unseal(c, KEY);
    expect(back?.active).toBe(3);
    expect(back?.accounts[0].user.id).toBe(3);
    expect(back?.accounts.length).toBeLessThan(3);
  });

  test("adding an account asks GitHub for its account picker", () => {
    const c = config({ GITHUB_CLIENT_ID: "Iv1.abc", APP_BASE_URL: "https://riffle.example/app" } as unknown as NodeJS.ProcessEnv);
    expect(new URL(authorizeUrl(c, "st", { selectAccount: true })).searchParams.get("prompt")).toBe("select_account");
    expect(new URL(authorizeUrl(c, "st")).searchParams.get("prompt")).toBeNull();
  });
});

describe("session helpers", () => {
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

describe("own installations", () => {
  const c = config({ GITHUB_CLIENT_ID: "Iv1.abc", APP_BASE_URL: "https://riffle.example/app" } as unknown as NodeJS.ProcessEnv);
  const inst = (id: number, login: string, type: "User" | "Organization") => ({ id, account: { login, type } });
  const fake = (memberships: Record<string, number | { state: string; role: string }>) =>
    (async (url: string) => {
      const u = new URL(url);
      if (u.pathname === "/user/installations") {
        const list = [
          inst(1, "Me", "User"),
          inst(2, "friend", "User"), // a collaborator on one of friend's repos
          inst(3, "my-org", "Organization"),
          inst(4, "their-org", "Organization"), // an outside collaborator
          inst(5, "pending-org", "Organization"),
          inst(6, "flaky-org", "Organization"),
        ];
        return new Response(JSON.stringify({ total_count: list.length, installations: list }));
      }
      const org = decodeURIComponent(u.pathname.split("/").pop() as string);
      const m = memberships[org] ?? 404;
      return typeof m === "number" ? new Response("{}", { status: m }) : new Response(JSON.stringify(m));
    }) as unknown as typeof fetch;

  test("keeps the user's own account and orgs they actively belong to, nobody else's", async () => {
    const got = await ownInstallations(
      c,
      "tok",
      "me",
      fake({ "my-org": { state: "active", role: "member" }, "pending-org": { state: "pending", role: "member" }, "flaky-org": 500 }),
    );
    expect(got.map((i) => i.account_login)).toEqual(["Me", "my-org"]);
  });

  test("a failing membership check hides the org instead of showing it", async () => {
    const boom = (async (url: string) => {
      if (new URL(url).pathname === "/user/installations") {
        return new Response(JSON.stringify({ total_count: 1, installations: [inst(9, "acme", "Organization")] }));
      }
      throw new Error("network");
    }) as unknown as typeof fetch;
    expect(await ownInstallations(c, "tok", "me", boom)).toEqual([]);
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
