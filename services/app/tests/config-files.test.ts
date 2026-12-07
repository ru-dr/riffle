import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, createVerify } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkFile, isOrgRepo, parsePush, storeFile, syncInstallation, type Reader } from "../worker/config-files";
import { appJwt, GitHubApp, Transient, type FileRead } from "../worker/github-app";
import { FakePool } from "./fake-db";

const ROOT = join(import.meta.dir, "..", "..", "..");

test("the bundled org_config schema is the contract's", () => {
  const contract = readFileSync(join(ROOT, "contracts", "org_config.schema.json"), "utf8");
  const copy = readFileSync(join(import.meta.dir, "..", "lib", "org_config.schema.json"), "utf8");
  expect(JSON.parse(copy)).toEqual(JSON.parse(contract));
});

describe("checkFile", () => {
  test("the example files are valid", () => {
    for (const f of ["org.riffle.yml", "repo.riffle.yml"]) {
      const c = checkFile(readFileSync(join(ROOT, "fixtures", "config", f), "utf8"));
      expect("config" in c ? c.config.schema_version : c.error).toMatch(/^5\./);
    }
  });
  test("only schema_version is valid", () => {
    expect(checkFile('schema_version: "5.2"\n')).toEqual({ config: { schema_version: "5.2" } });
  });
  test("bad YAML, a list, an unknown key or a bad value is an error", () => {
    for (const text of ["a: [", "- 1\n- 2\n", 'schema_version: "5.2"\nnot_a_key: 1\n', 'schema_version: "5.2"\nranking: { mode: fastest }\n', "ranking: {}\n"]) {
      const c = checkFile(text);
      expect("error" in c).toBe(true);
    }
  });
  test("a huge file is refused before parsing", () => {
    expect(checkFile("#".repeat(70_000))).toEqual({ error: "larger than 64 KiB" });
  });
});

describe("storeFile", () => {
  const valid: FileRead = { status: "found", text: 'schema_version: "5.2"\nranking: { mode: risk_first }\n', sha: "abc" };

  test("a valid file replaces the stored config and clears the error", async () => {
    const pool = new FakePool();
    expect(await storeFile("48213", "acme-corp/payments", valid, pool)).toBe("stored");
    const ins = pool.log.find((r) => r.text.includes("INSERT INTO repo_settings"))!;
    expect(ins.text).toContain("config = EXCLUDED.config");
    expect(ins.values).toEqual(["48213", "acme-corp/payments", "repo", JSON.stringify({ schema_version: "5.2", ranking: { mode: "risk_first" } }), "abc"]);
  });

  test("an invalid file keeps the last valid config and records the error", async () => {
    const pool = new FakePool();
    expect(await storeFile("48213", "acme-corp/payments", { status: "found", text: "ranking: {}\n", sha: "def" }, pool)).toBe("invalid");
    const ins = pool.log.find((r) => r.text.includes("INSERT INTO repo_settings"))!;
    expect(ins.text).not.toContain("config = EXCLUDED.config");
    expect(ins.values?.slice(0, 4)).toEqual(["48213", "acme-corp/payments", "repo", "def"]);
    expect(String(ins.values?.[4])).toContain("schema_version");
  });

  test("404 clears the stored file", async () => {
    const pool = new FakePool();
    expect(await storeFile("48213", "acme-corp/payments", { status: "missing", why: "404" }, pool)).toBe("cleared");
    expect(pool.texts()[2]).toBe("DELETE FROM repo_settings WHERE tenant_id = $1 AND full_name = $2");
    expect(pool.texts().some((t) => t.includes("INSERT"))).toBe(false);
  });

  test("the .github repository is the org file, one per tenant", async () => {
    const pool = new FakePool();
    await storeFile("48213", "acme-corp/.github", valid, pool);
    expect(pool.texts()[2]).toContain("scope = 'org' AND full_name <> $2");
    expect(pool.log.find((r) => r.text.includes("INSERT"))!.values?.[2]).toBe("org");
    expect(isOrgRepo("acme-corp/.github") && !isOrgRepo("acme-corp/github")).toBe(true);
  });
});

describe("syncInstallation", () => {
  test("reads the org file and each repo, skipping the .github repo as a repo", async () => {
    const asked: string[] = [];
    const gh: Reader = {
      readFile: async (_i, repo) => {
        asked.push(repo);
        return repo === "acme-corp/web" ? { status: "found", text: 'schema_version: "5.2"\n', sha: "s" } : { status: "missing", why: "404" };
      },
    };
    const counts = await syncInstallation(gh, "48213", "acme-corp", ["acme-corp/web", "acme-corp/api", "acme-corp/.github"], new FakePool());
    expect(asked.sort()).toEqual(["acme-corp/.github", "acme-corp/api", "acme-corp/web"]);
    expect(counts).toEqual({ cleared: 2, stored: 1, invalid: 0 });
  });

  test("a failed read fails the sync, so the event is retried", async () => {
    const gh: Reader = { readFile: async () => { throw new Transient("rate limited"); } };
    await expect(syncInstallation(gh, "48213", "acme-corp", ["acme-corp/web"], new FakePool())).rejects.toThrow("rate limited");
  });
});

describe("parsePush", () => {
  const push = { delivery_id: "d", tenant_id: "48213", repo: "acme-corp/web", kind: "push", after: "a".repeat(40), received_at: "2026-12-06T00:00:00Z" };
  test("a push is read; other kinds are skipped", () => {
    expect(parsePush(JSON.stringify(push))).toEqual({ tenant_id: "48213", repo: "acme-corp/web", after: "a".repeat(40) });
    expect(parsePush(JSON.stringify({ ...push, kind: "pr_closed" }))).toBeNull();
  });
  test("a malformed push throws", () => {
    expect(() => parsePush(JSON.stringify({ ...push, after: "nope" }))).toThrow();
    expect(() => parsePush(JSON.stringify({ ...push, tenant_id: "0" }))).toThrow();
  });
});

describe("GitHubApp", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const cfg = { appId: "123", privateKey: pem, apiUrl: "https://api.example" };

  test("the JWT is RS256 signed by the App's key", () => {
    const [h, b, s] = appJwt(cfg, 1_000_000).split(".");
    expect(JSON.parse(Buffer.from(b, "base64url").toString())).toEqual({ iat: 999_940, exp: 1_000_540, iss: "123" });
    expect(createVerify("RSA-SHA256").update(`${h}.${b}`).verify(publicKey, Buffer.from(s, "base64url"))).toBe(true);
  });

  function fake(file: Response) {
    const calls: string[] = [];
    const f = (async (url: string | URL | Request) => {
      calls.push(String(url));
      if (String(url).endsWith("/access_tokens"))
        return new Response(JSON.stringify({ token: "t", expires_at: new Date(Date.now() + 3600_000).toISOString() }), { status: 201 });
      return file.clone();
    }) as typeof fetch;
    return { gh: new GitHubApp(cfg, f), calls };
  }

  test("a file is decoded; the token is cached", async () => {
    const body = { type: "file", sha: "s1", encoding: "base64", content: Buffer.from("schema_version: '5.2'\n").toString("base64") };
    const { gh, calls } = fake(new Response(JSON.stringify(body), { status: 200 }));
    expect(await gh.readFile("48213", "acme-corp/web", ".github/riffle.yml", "a".repeat(40))).toEqual({
      status: "found",
      text: "schema_version: '5.2'\n",
      sha: "s1",
    });
    await gh.readFile("48213", "acme-corp/web", ".github/riffle.yml");
    expect(calls.filter((c) => c.endsWith("/access_tokens")).length).toBe(1);
    expect(calls[1]).toBe(`https://api.example/repos/acme-corp/web/contents/.github/riffle.yml?ref=${"a".repeat(40)}`);
  });

  test("404 and no access are missing; a rate limit or 5xx is transient", async () => {
    expect((await fake(new Response("", { status: 404 })).gh.readFile("1", "o/r", "p")).status).toBe("missing");
    expect((await fake(new Response("", { status: 403 })).gh.readFile("1", "o/r", "p")).status).toBe("missing");
    const limited = new Response("", { status: 403, headers: { "x-ratelimit-remaining": "0" } });
    await expect(fake(limited).gh.readFile("1", "o/r", "p")).rejects.toBeInstanceOf(Transient);
    await expect(fake(new Response("", { status: 502 })).gh.readFile("1", "o/r", "p")).rejects.toBeInstanceOf(Transient);
  });
});
