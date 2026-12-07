// The query helper and the installation worker on a real Postgres with the real migrations, connected
// as a riffle_app login like the services in the cluster (row-level security on). Skipped unless
// APP_TEST_DATABASE_URL points at an empty database as an admin (its public schema is dropped):
//
//   docker run -d --name pg -e POSTGRES_PASSWORD=pw -p 5432:5432 postgres:17
//   APP_TEST_DATABASE_URL=postgresql://postgres:pw@localhost:5432/postgres bun test
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client, Pool } from "pg";
import { withTenant, type Connector } from "../lib/db";
import { openQueue, overview, prHistory, queueChangesSince, tenantPlan } from "../lib/queries";
import { parseQueueEvent, QUEUE_CHANNEL } from "../lib/live";
import { applyEvent, type InstallationEvent } from "../worker/installations";
import { storeFile } from "../worker/config-files";
import { readConfigFiles } from "../lib/config-files";
import { readSettingsPage, writeSettings } from "../lib/settings";
import { toOrgConfig, type SettingsInput } from "../lib/settings-model";
import { MODEL_DEFAULTS } from "../lib/model-settings";
import { readModelPage } from "../lib/model-status";
import { repoBackfills } from "../lib/queries";
import { readRetrainRequests, requestRetrain, RETRAIN_DAILY_LIMIT } from "../lib/retrain";

const URL_ = process.env.APP_TEST_DATABASE_URL;
const MIGRATIONS = join(import.meta.dir, "..", "..", "..", "infra", "db", "migrations");

describe.skipIf(!URL_)("on Postgres", () => {
  let pool: Pool;
  let db: Connector;
  let admin: Client;

  beforeAll(async () => {
    admin = new Client({ connectionString: URL_ });
    await admin.connect();
    await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
    await admin.query("DROP ROLE IF EXISTS app_test");
    for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
      await admin.query(readFileSync(join(MIGRATIONS, f), "utf8").split("-- migrate:down")[0].replace("-- migrate:up", ""));
    }
    await admin.query("CREATE ROLE app_test LOGIN PASSWORD 'pw' IN ROLE riffle_app");
    const u = new URL(URL_ as string);
    u.username = "app_test";
    u.password = "pw";
    pool = new Pool({ connectionString: u.toString(), max: 2 });
    db = pool as unknown as Connector;
  });

  afterAll(async () => {
    await pool?.end();
    await admin?.end();
  });

  const install = (tenant_id: string, login: string): InstallationEvent => ({
    delivery_id: `d-${tenant_id}`,
    tenant_id,
    event: "installation",
    action: "created",
    account_login: login,
    account_type: "Organization",
    repositories_added: [{ id: Number(tenant_id) * 10, full_name: `${login}/web` }],
    repositories_removed: [],
    received_at: "2026-12-03T10:00:00Z",
  });

  test("the worker registers installations under row-level security", async () => {
    expect((await overview("48213", db)).tenant).toBeNull();
    expect(await applyEvent(install("48213", "acme-corp"), db)).toBe("tenant_active");
    expect(await applyEvent(install("99", "other"), db)).toBe("tenant_active");
    expect(await applyEvent(install("48213", "acme-corp"), db)).toBe("tenant_active"); // idempotent
    const o = await overview("48213", db);
    expect(o.tenant?.account_login).toBe("acme-corp");
    expect(o.repos).toBe(1);
    expect(o.scores).toBe(0);
  });

  test("riffle.yml files: stored as the tenant, an invalid one keeps the last valid, 404 clears", async () => {
    const valid = { status: "found" as const, text: 'schema_version: "5.2"\nranking: { mode: risk_first }\n', sha: "s1" };
    expect(await storeFile("48213", "acme-corp/web", valid, db)).toBe("stored");
    expect(await storeFile("48213", "acme-corp/.github", { ...valid, sha: "s0" }, db)).toBe("stored");
    expect(await storeFile("48213", "acme-corp/web", { status: "found", text: "ranking: [", sha: "s2" }, db)).toBe("invalid");
    let files = await readConfigFiles("48213", db);
    expect(files.map((f) => [f.full_name, f.scope, f.in_force, f.error !== null])).toEqual([
      ["acme-corp/.github", "org", true, false],
      ["acme-corp/web", "repo", true, true],
    ]);
    const { rows } = await admin.query("SELECT config, file_sha FROM repo_settings WHERE full_name = 'acme-corp/web'");
    expect(rows[0]).toEqual({ config: { schema_version: "5.2", ranking: { mode: "risk_first" } }, file_sha: "s2" });
    expect(await readConfigFiles("99", db)).toEqual([]);
    // A renamed account replaces the org row; an unregistered tenant stores nothing.
    expect(await storeFile("48213", "acme-renamed/.github", valid, db)).toBe("stored");
    expect((await readConfigFiles("48213", db)).filter((f) => f.scope === "org").map((f) => f.full_name)).toEqual(["acme-renamed/.github"]);
    await storeFile("77", "ghost/web", valid, db);
    expect((await admin.query("SELECT count(*)::int AS n FROM repo_settings WHERE tenant_id = '77'")).rows[0].n).toBe(0);
    expect(await storeFile("48213", "acme-corp/web", { status: "missing", why: "404" }, db)).toBe("cleared");
    files = await readConfigFiles("48213", db);
    expect(files.map((f) => f.full_name)).toEqual(["acme-renamed/.github"]);
    await admin.query("DELETE FROM repo_settings");
  });

  test("the queue: latest score per PR, own tenant only, closed PRs left out", async () => {
    const row = (d: string, tenant: string, pr: number, at: string, rank: number | null) =>
      admin.query(
        `INSERT INTO score_results (delivery_id, tenant_id, repo, pr_number, head_sha, rank_score, rank_band,
           model_version, rank_mode, unranked_reason, scored_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [d, tenant, tenant === "99" ? "other/web" : "acme-corp/web", pr, "a".repeat(40), rank,
         rank === null ? null : "standard", rank === null ? null : "m/1/new_repos", rank === null ? null : "merge_first",
         rank === null ? "model_unavailable" : null, at],
      );
    const now = Date.now();
    const ago = (h: number) => new Date(now - h * 3600_000).toISOString();
    await row("s1", "48213", 1, ago(3), 0.2);
    await row("s2", "48213", 1, ago(1), 0.8); // newer score of PR 1
    await row("s3", "48213", 2, ago(2), null); // unranked, still shown
    await row("s4", "48213", 3, ago(2), 0.5); // closed below
    await row("s5", "99", 1, ago(1), 0.9); // another tenant
    await row("s6", "48213", 4, ago(2), 0.4); // closed below, seen only by the labeler so far
    await row("s7", "48213", 5, ago(1), 0.6); // closed, then reopened and ranked again: stays
    await admin.query(
      `INSERT INTO mined_prs ("tenant_id", "repo", "pr_number", "closed_at") VALUES ('48213', 'acme-corp/web', 3, now())`,
    );
    await admin.query(
      `INSERT INTO outcome_prs (tenant_id, repo, pr_number, closed_at) VALUES
         ('48213', 'acme-corp/web', 4, now()), ('48213', 'acme-corp/web', 5, $1)`,
      [ago(5)],
    );
    const q = await openQueue("48213", db);
    expect(q.map((s) => [s.pr_number, s.delivery_id]).sort()).toEqual([
      [1, "s2"],
      [2, "s3"],
      [5, "s7"],
    ]);
    expect((await prHistory("48213", "acme-corp/web", 1, db)).map((s) => s.delivery_id)).toEqual(["s2", "s1"]);
    expect(await prHistory("48213", "other/web", 1, db)).toEqual([]);
    expect((await openQueue("99", db)).map((s) => s.delivery_id)).toEqual(["s5"]);
  });

  test("plans: free by default, pro set by hand; the history window follows the plan", async () => {
    expect(await tenantPlan("48213", db)).toEqual({ plan: "free", max_repos: 5, history_days: 30, repo_model: false });
    expect((await overview("48213", db)).plan.plan).toBe("free");
    await admin.query(
      `INSERT INTO score_results (delivery_id, tenant_id, repo, pr_number, head_sha, unranked_reason, scored_at)
       VALUES ('old', '48213', 'acme-corp/web', 7, $1, 'plan_limit', now() - interval '40 days')`,
      ["b".repeat(40)],
    );
    expect(await prHistory("48213", "acme-corp/web", 7, db)).toEqual([]); // older than free's 30 days
    await admin.query("UPDATE tenants SET plan = 'pro' WHERE tenant_id = '48213'");
    try {
      expect(await tenantPlan("48213", db)).toEqual({ plan: "pro", max_repos: null, history_days: 365, repo_model: true });
      expect((await prHistory("48213", "acme-corp/web", 7, db)).map((s) => s.delivery_id)).toEqual(["old"]);
      await expect(admin.query("UPDATE tenants SET plan = 'gold' WHERE tenant_id = '48213'")).rejects.toThrow(/check/);
    } finally {
      await admin.query("UPDATE tenants SET plan = 'free' WHERE tenant_id = '48213'");
      await admin.query("DELETE FROM score_results WHERE delivery_id = 'old'");
    }
  });

  test("row-level security holds even if a query forgets its WHERE", async () => {
    const seen = await withTenant("48213", (q) => q<{ tenant_id: string }>("SELECT DISTINCT tenant_id FROM score_results"), {
      connector: db,
    });
    expect(seen).toEqual([{ tenant_id: "48213" }]);
  });

  test("the setting does not outlive the transaction on a pooled connection", async () => {
    await withTenant("48213", async () => null, { connector: db });
    const c = await pool.connect();
    try {
      const r = await c.query("SELECT count(*)::int AS n FROM score_results");
      expect(r.rows[0].n).toBe(0);
    } finally {
      c.release();
    }
  });

  test("dashboard transactions cannot write", async () => {
    await expect(
      withTenant("48213", (q) => q("DELETE FROM score_results"), { connector: db, readOnly: true }),
    ).rejects.toThrow(/read-only/);
  });

  test("uninstall marks the tenant deleting and keeps its rows", async () => {
    expect(await applyEvent({ ...install("48213", "acme-corp"), action: "deleted" }, db)).toBe("tenant_deleting");
    const o = await overview("48213", db);
    expect(o.tenant?.status).toBe("deleting");
    expect(o.scores).toBe(1);
    expect(await applyEvent(install("48213", "acme-corp"), db)).toBe("tenant_active"); // reinstall cancels it
  });

  // ---- settings (migration 20261207000001, ADR 0036)

  const input = (over: Partial<SettingsInput> = {}): SettingsInput => ({
    settings: { mode: "risk_first", seniorTop: 0.1, reviewTop: 0.3, minScored: 30 },
    aiReview: true,
    reposShown: [482130],
    reposOn: [],
    ...over,
  });

  test("settings are saved and read back as the tenant; a repo turned off stays listed", async () => {
    const before = await readSettingsPage("48213", db);
    expect(before.registered).toBe(true);
    expect(before.stored.saved).toBe(false);
    expect(before.repos.map((r) => [r.full_name, r.enabled])).toEqual([["acme-corp/web", true]]);
    expect(await writeSettings("48213", input(), "octocat", db)).toBe("saved");
    const after = await readSettingsPage("48213", db);
    expect(after.stored).toMatchObject({
      saved: true,
      updated_by: "octocat",
      settings: { mode: "risk_first", seniorTop: 0.1, reviewTop: 0.3, minScored: 30 },
    });
    expect(after.aiReview).toBe(true);
    expect(after.repos.map((r) => [r.full_name, r.enabled])).toEqual([["acme-corp/web", false]]);
    expect((await overview("48213", db)).enabled_repos).toBe(0);
    // Saving again updates the one row; the worker's reinstall keeps the switch.
    expect(await writeSettings("48213", input({ aiReview: false }), "hubot", db)).toBe("saved");
    expect(await applyEvent(install("48213", "acme-corp"), db)).toBe("tenant_active");
    const again = await readSettingsPage("48213", db);
    expect([again.stored.updated_by, again.aiReview, again.repos[0].enabled]).toEqual(["hubot", false, false]);
    const rows = await admin.query("SELECT tenant_id, config FROM tenant_settings");
    expect(rows.rows).toEqual([{ tenant_id: "48213", config: toOrgConfig(input().settings) }]);
    // Keys the page does not edit (monitoring, anything added later) survive a save.
    const monitoring = { drift: { enabled: true, threshold: 0.2 } };
    await admin.query("UPDATE tenant_settings SET config = config || $1::jsonb WHERE tenant_id = '48213'", [JSON.stringify({ monitoring })]);
    expect(await writeSettings("48213", input({ settings: { mode: "merge_first", seniorTop: 0.05, reviewTop: 0.2, minScored: 20 } }), "octocat", db)).toBe(
      "saved",
    );
    const merged = (await admin.query("SELECT config FROM tenant_settings WHERE tenant_id = '48213'")).rows[0].config;
    expect(merged).toEqual({ ...toOrgConfig({ mode: "merge_first", seniorTop: 0.05, reviewTop: 0.2, minScored: 20 }), monitoring });
  });

  test("row-level security: another tenant neither sees nor changes the row", async () => {
    expect((await readSettingsPage("99", db)).stored.saved).toBe(false);
    const n = await withTenant("99", (q) => q("UPDATE tenant_settings SET updated_by = 'mallory' RETURNING 1"), { connector: db });
    expect(n).toEqual([]);
    await expect(
      withTenant("99", (q) => q("INSERT INTO tenant_settings (tenant_id, config, updated_by) VALUES ('48213', '{}', 'mallory')"), {
        connector: db,
      }),
    ).rejects.toThrow(/row-level security/);
    // A repo id of another tenant in the form changes nothing there.
    await writeSettings("99", input({ reposShown: [990], reposOn: [] }), "other", db);
    expect((await readSettingsPage("99", db)).repos.map((r) => r.enabled)).toEqual([false]);
    await writeSettings("99", input({ reposShown: [482130], reposOn: [] }), "other", db);
    expect((await admin.query("SELECT enabled FROM repos WHERE repo_id = 482130")).rows).toEqual([{ enabled: false }]);
    await writeSettings("48213", input({ reposOn: [482130] }), "octocat", db);
    expect((await admin.query("SELECT enabled FROM repos WHERE repo_id = 482130")).rows).toEqual([{ enabled: true }]);
  });

  test("the service role may not delete settings, and the dashboard's reads cannot write them", async () => {
    await expect(withTenant("48213", (q) => q("DELETE FROM tenant_settings"), { connector: db })).rejects.toThrow(
      /permission denied/,
    );
    await expect(
      withTenant("48213", (q) => q("UPDATE tenant_settings SET updated_by = 'x'"), { connector: db, readOnly: true }),
    ).rejects.toThrow(/read-only/);
    await expect(admin.query("INSERT INTO tenant_settings (tenant_id, config, updated_by) VALUES ('99', '[]', 'x')")).rejects.toThrow(
      /check/,
    );
  });

  test("an installation not registered yet saves nothing", async () => {
    expect(await writeSettings("123456", input(), "octocat", db)).toBe("not_registered");
    expect((await readSettingsPage("123456", db)).registered).toBe(false);
  });

  test("the preview reads each PR's latest prediction with p_label_bad", async () => {
    await admin.query(
      `INSERT INTO score_results (delivery_id, tenant_id, repo, pr_number, head_sha, rank_score, rank_band, model_version,
         rank_mode, p_lands_clean, p_lands_after_rework, p_goes_nowhere, predictions, scored_at)
       VALUES ('pv1', '48213', 'acme-corp/web', 40, $1, 0.5, 'standard', 'm', 'merge_first', 0.4, 0.2, 0.4,
               '{"p_label_bad": 0.03}', now())`,
      ["c".repeat(40)],
    );
    const pr = (await readSettingsPage("48213", db)).prs.find((p) => p.pr_number === 40);
    expect(pr).toEqual({ repo: "acme-corp/web", pr_number: 40, p_lands_clean: 0.4, p_lands_after_rework: 0.2, p_label_bad: 0.03, open: true });
  });

  // ---- the Model section (migration 20261208000001, ADR 0037 and 0039)

  test("model settings: lifecycle into rules, drift into config, merged; read back with the health rows", async () => {
    await admin.query("UPDATE tenant_settings SET rules = $1::jsonb WHERE tenant_id = '48213'", [
      JSON.stringify({ level: "org", model: { per_repo_layer: { kept: true } } }),
    ]);
    const lifecycle = { ...MODEL_DEFAULTS.lifecycle, retrain: { ...MODEL_DEFAULTS.lifecycle.retrain, schedule: "daily" as const }, calibration: "platt" as const };
    const drift = { enabled: true, threshold: 0.3, windowDays: 14 };
    expect(await writeSettings("48213", { ...input(), model: { lifecycle, drift } }, "octocat", db)).toBe("saved");
    const row = (await admin.query("SELECT config, rules FROM tenant_settings WHERE tenant_id = '48213'")).rows[0];
    expect(row.rules.level).toBe("org");
    expect(row.rules.model.per_repo_layer).toEqual({ kept: true });
    expect(row.rules.model.lifecycle.retrain.schedule).toBe("daily");
    expect(row.config.monitoring.drift).toEqual({ enabled: true, threshold: 0.3, window_days: 14 });
    expect(row.config.ranking.mode).toBe("risk_first");

    // what serves and how it is doing, as health.py and the scorer write it
    await admin.query(
      `INSERT INTO score_results (delivery_id, tenant_id, repo, pr_number, head_sha, rank_score, rank_band, model_version, rank_mode, scored_at)
       VALUES ('m1', '48213', 'acme-corp/web', 50, $1, 0.5, 'standard', 'riffle-outcome-setup-g/7/new_repos', 'merge_first', now())`,
      ["d".repeat(40)],
    );
    await admin.query(
      `INSERT INTO model_health (tenant_id, day, repo, model_name, model_version, status, n_outcomes, validation_skill, retrain_reason)
       VALUES ('48213', current_date - 1, 'acme-corp/web', 'riffle-outcome-setup-g', 'riffle-outcome-setup-g/7/new_repos', 'ok', 0, 0.1, 'schedule'),
              ('48213', current_date, 'acme-corp/web', 'riffle-outcome-setup-g', 'riffle-outcome-setup-g/7/new_repos', 'insufficient_data', 0, 0.1, NULL),
              ('99', current_date, 'other/web', 'riffle-outcome-setup-g', 'riffle-outcome-setup-g/7/new_repos', 'drift', 0, NULL, 'drift')`,
    );
    const page = await readModelPage("48213", db);
    expect(page.settings.lifecycle).toEqual(lifecycle);
    expect(page.settings.drift).toEqual(drift);
    expect(page.repos.map((r) => r.repo)).toEqual(["acme-corp/web"]); // not the other tenant's
    const web = page.repos[0];
    expect(web.model_version).toBe("riffle-outcome-setup-g/7/new_repos");
    expect(web.own_model).toBe(false);
    expect(web.health?.status).toBe("insufficient_data");
    expect(web.health?.live_skill).toBeNull();
    expect(web.health?.validation_skill).toBe(0.1);
    expect(web.last_retrain?.reason).toBe("schedule");
    expect(page.global).toMatchObject({ version: "7", statuses: { ok: 0, warn: 0, drift: 0, insufficient_data: 1 } });
  });

  // ---- history backfill progress (repo_backfills, migration 20261211000001, ADR 0040)

  test("backfills: the repos trigger's rows, own tenant only, counts kept as null until written", async () => {
    const mine = await repoBackfills("48213", db);
    expect([...mine.keys()]).toEqual(["acme-corp/web"]); // inserted enabled by the install: pending
    expect(mine.get("acme-corp/web")).toMatchObject({ status: "pending", attempts: 0, rows_written: null, rescored: null, error: null });
    await admin.query(
      `UPDATE repo_backfills SET status = 'done', finished_at = now(), rows_written = 0, rescored = 3 WHERE tenant_id = '48213'`,
    );
    const done = (await repoBackfills("48213", db)).get("acme-corp/web")!;
    expect(done.status).toBe("done");
    expect(done.rows_written).toBe(0); // measured, none: 0, not null
    expect(done.rescored).toBe(3);
    expect(done.finished_at).toBeInstanceOf(Date);
    expect([...(await repoBackfills("99", db)).keys()]).toEqual(["other/web"]);
    expect((await repoBackfills("123456", db)).size).toBe(0);
  });

  // ---- "Retrain now" (retrain_requests, migration 20261212000001, ADR 0043)

  test("retrain requests: one open per repo, a daily limit, known repos only, own tenant only", async () => {
    expect(await requestRetrain("48213", "acme-corp/web", "octocat", db)).toBe("requested");
    expect(await requestRetrain("48213", "acme-corp/web", "octocat", db)).toBe("already_open");
    expect(await requestRetrain("48213", "acme-corp/nope", "octocat", db)).toBe("unknown_repo");
    expect(await requestRetrain("48213", "other/web", "octocat", db)).toBe("unknown_repo"); // another tenant's repo
    expect(await requestRetrain("123456", "x/y", "octocat", db)).toBe("not_registered");
    // The partial unique index holds even when the dashboard's checks are bypassed.
    await expect(
      withTenant("48213", (q) => q("INSERT INTO retrain_requests (tenant_id, repo, requested_by) VALUES ('48213', 'acme-corp/web', 'x')"), {
        connector: db,
      }),
    ).rejects.toThrow(/duplicate key/);
    // Another tenant cannot ask in this tenant's name.
    await expect(
      withTenant("99", (q) => q("INSERT INTO retrain_requests (tenant_id, repo, requested_by) VALUES ('48213', 'acme-corp/api', 'mallory')"), {
        connector: db,
      }),
    ).rejects.toThrow(/row-level security/);
    // The dashboard's login may not move a request along: that is the retrain job's role.
    await expect(withTenant("48213", (q) => q("UPDATE retrain_requests SET status = 'done', handled_at = now()"), { connector: db })).rejects.toThrow(
      /permission denied/,
    );
    await expect(withTenant("48213", (q) => q("DELETE FROM retrain_requests"), { connector: db })).rejects.toThrow(/permission denied/);

    let info = await readRetrainRequests("48213", db);
    expect(info.latest["acme-corp/web"]).toMatchObject({ status: "pending", requested_by: "octocat", handled_at: null });
    expect(info.last_day).toBe(1);
    expect((await readRetrainRequests("99", db)).latest).toEqual({});

    // Finished requests (written as the admin here) count against the day's limit.
    await admin.query(
      `INSERT INTO retrain_requests (tenant_id, repo, requested_by, status, handled_at)
       SELECT '48213', 'acme-corp/web', 'octocat', 'done', now() FROM generate_series(1, $1)`,
      [RETRAIN_DAILY_LIMIT - 1],
    );
    await admin.query("INSERT INTO repos (tenant_id, repo_id, full_name) VALUES ('48213', 482131, 'acme-corp/api')");
    expect(await requestRetrain("48213", "acme-corp/api", "octocat", db)).toBe("daily_limit");
    await admin.query("UPDATE retrain_requests SET requested_at = now() - interval '25 hours' WHERE status = 'done'");
    expect(await requestRetrain("48213", "acme-corp/api", "octocat", db)).toBe("requested");
    info = await readRetrainRequests("48213", db);
    expect(info.last_day).toBe(2);
  });

  test("retrain requests: the trainer's role claims and finishes them as the tenant (retrain.py's SQL)", async () => {
    await admin.query("DROP ROLE IF EXISTS trainer_test");
    await admin.query("CREATE ROLE trainer_test LOGIN PASSWORD 'pw' IN ROLE riffle_app, riffle_retrain_worker");
    const u = new URL(URL_ as string);
    u.username = "trainer_test";
    u.password = "pw";
    const trainer = new Pool({ connectionString: u.toString(), max: 1 });
    try {
      const asTenant = async (tenant: string, sql: string, values: unknown[]) => {
        const c = await trainer.connect();
        try {
          await c.query("BEGIN");
          await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
          const r = await c.query(sql, values);
          await c.query("COMMIT");
          return r.rows;
        } catch (e) {
          await c.query("ROLLBACK");
          throw e;
        } finally {
          c.release();
        }
      };
      // services/trainer/riffle_trainer/retrain.py claim(), with psycopg's %s as $n
      const claim = `UPDATE retrain_requests r SET status = 'running', started_at = now()
        FROM (SELECT id FROM retrain_requests WHERE tenant_id = $1
                AND (status = 'pending' OR (status = 'running' AND started_at < now() - make_interval(hours => $2)))
              ORDER BY requested_at, id LIMIT 1 FOR UPDATE SKIP LOCKED) c
        WHERE r.id = c.id RETURNING r.id, r.repo, r.requested_by`;
      const first = await asTenant("48213", claim, ["48213", 5]);
      expect(first.map((r) => r.repo)).toEqual(["acme-corp/web"]);
      const second = await asTenant("48213", claim, ["48213", 5]);
      expect(second.map((r) => r.repo)).toEqual(["acme-corp/api"]);
      expect(await asTenant("48213", claim, ["48213", 5])).toEqual([]);
      expect(await asTenant("99", claim, ["48213", 5])).toEqual([]); // another tenant's view: nothing
      await asTenant(
        "48213",
        `UPDATE retrain_requests SET status = $1, handled_at = now(), registered_version = $2, error = $3
          WHERE id = $4 AND tenant_id = $5 AND status = 'running'`,
        ["done", "8", null, first[0].id, "48213"],
      );
      const info = await readRetrainRequests("48213", db);
      expect(info.latest["acme-corp/web"]).toMatchObject({ status: "done", registered_version: "8" });
      expect(info.latest["acme-corp/api"].status).toBe("running");
      // A request still open counts as open: no second one for the same repo.
      expect(await requestRetrain("48213", "acme-corp/api", "octocat", db)).toBe("already_open");
      // done: a new request may be made
      expect(await requestRetrain("48213", "acme-corp/web", "octocat", db)).toBe("requested");
    } finally {
      await trainer.end();
      await admin.query("DROP OWNED BY trainer_test; DROP ROLE IF EXISTS trainer_test");
    }
  });
  test("queue writes notify queue_changed with ids only; the count since a moment follows them", async () => {
    const listener = new Client({ connectionString: URL_ });
    await listener.connect();
    const got: string[] = [];
    listener.on("notification", (m) => {
      if (m.channel === QUEUE_CHANNEL && m.payload) got.push(m.payload);
    });
    await listener.query(`LISTEN ${QUEUE_CHANNEL}`);
    const [{ now: since }] = (await admin.query("SELECT clock_timestamp() AS now")).rows as { now: Date }[];
    const score = (delivery: string) =>
      withTenant("48213", (q) =>
        q(
          `INSERT INTO score_results (delivery_id, tenant_id, repo, pr_number, head_sha, unranked_reason, scored_at)
           VALUES ($1, '48213', 'acme-corp/web', 900, $2, 'no_model', now())`,
          [delivery, "c".repeat(40)],
        ), { connector: db });
    try {
      // A closed PR the queue never showed (a backfill of old outcomes) says nothing.
      await withTenant("48213", (q) => q(`INSERT INTO outcome_prs (tenant_id, repo, pr_number, closed_at) VALUES ('48213', 'acme-corp/web', 901, now())`), { connector: db });
      await score("live-1");
      await score("live-2");
      await withTenant("48213", (q) => q(`INSERT INTO outcome_prs (tenant_id, repo, pr_number, closed_at) VALUES ('48213', 'acme-corp/web', 900, now())`), { connector: db });
      await withTenant("48213", (q) => q(`UPDATE outcome_prs SET title = 'x' WHERE tenant_id = '48213' AND pr_number = 900`), { connector: db });
      await new Promise((r) => setTimeout(r, 200));
      expect(got.map((p) => JSON.parse(p))).toEqual([
        { tenant: "48213", repo: "acme-corp/web", pr: 900, kind: "opened" },
        { tenant: "48213", repo: "acme-corp/web", pr: 900, kind: "scored" },
        { tenant: "48213", repo: "acme-corp/web", pr: 900, kind: "closed" },
      ]); // the title update says nothing: only closed_at becoming set does
      for (const p of got) expect(parseQueueEvent(p)).not.toBeNull();
      expect(await queueChangesSince("48213", since, db)).toBe(1);
      expect(await queueChangesSince("99", since, db)).toBe(0);
    } finally {
      await listener.end();
    }
  });
});
