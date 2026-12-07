// The installation worker: reads installation-events and keeps the tenants and repos rows in step with GitHub, and
// keeps each .github/riffle.yml in repo_settings (on install, and on pushes from outcome-events).
// Bundled to dist/worker.mjs and run as `node worker.mjs`. Logs are JSON lines on stdout.
import { parsePush, syncInstallation, syncRepo, tenantRepos } from "./config-files";
import { appConfig, GitHubApp } from "./github-app";
import { applyEvent, parseEvent, type InstallationEvent } from "./installations";
import { handleBatch, Subscription } from "./pubsub";

function log(level: string, msg: string, fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ level, msg, time: new Date().toISOString(), ...fields }));
}

const SYNC_ACTIONS = new Set(["created", "added", "new_permissions_accepted"]);

async function syncFiles(gh: GitHubApp, e: InstallationEvent) {
  const repos =
    e.action === "new_permissions_accepted" ? await tenantRepos(e.tenant_id) : e.repositories_added.map((r) => r.full_name);
  const counts = await syncInstallation(gh, e.tenant_id, e.account_login, repos);
  log("info", "riffle.yml files read", { tenant_id: e.tenant_id, delivery_id: e.delivery_id, ...counts });
}

async function consume(
  project: string,
  subscription: string,
  stop: AbortSignal,
  handle: (body: string, messageId: string) => Promise<void>,
) {
  const sub = new Subscription(project, subscription);
  let backoff = 1000;
  while (!stop.aborted) {
    try {
      const batch = await sub.pull(10, stop);
      const { ack, nack } = await handleBatch(batch, (body, m) => handle(body, m.messageId));
      await sub.ack(ack);
      await sub.nack(nack);
      backoff = 1000;
    } catch (err) {
      if (stop.aborted) break;
      log("error", "pull failed", { subscription, error: String(err), retry_ms: backoff });
      await new Promise((r) => setTimeout(r, backoff));
      backoff = Math.min(backoff * 2, 60_000);
    }
  }
}

async function main() {
  const project = process.env.PUBSUB_PROJECT_ID;
  const installations = process.env.SUBSCRIPTION_APP_INSTALLATION_EVENTS;
  const outcomes = process.env.SUBSCRIPTION_APP_OUTCOME_EVENTS;
  if (!project || !installations) throw new Error("PUBSUB_PROJECT_ID and SUBSCRIPTION_APP_INSTALLATION_EVENTS are required");
  const app = appConfig();
  const gh = app ? new GitHubApp(app) : null;
  if (!gh) log("warn", "GITHUB_APP_ID or GITHUB_APP_PRIVATE_KEY not set: riffle.yml files are not read");
  const stop = new AbortController();
  for (const s of ["SIGTERM", "SIGINT"] as const) process.on(s, () => stop.abort());
  log("info", "installation worker started", { subscription: installations, files: outcomes && gh ? outcomes : null });

  const loops = [
    consume(project, installations, stop.signal, async (body, messageId) => {
      try {
        const e = parseEvent(body);
        const result = await applyEvent(e);
        log("info", "installation event applied", { delivery_id: e.delivery_id, tenant_id: e.tenant_id, action: e.action, result });
        if (gh && SYNC_ACTIONS.has(e.action)) await syncFiles(gh, e);
      } catch (err) {
        log("error", "installation event failed", { message_id: messageId, error: String(err) });
        throw err;
      }
    }),
  ];
  if (gh && outcomes)
    loops.push(
      consume(project, outcomes, stop.signal, async (body, messageId) => {
        try {
          const p = parsePush(body);
          if (!p) return;
          const result = await syncRepo(gh, p.tenant_id, p.repo, p.after);
          log("info", "riffle.yml read on push", { tenant_id: p.tenant_id, repo: p.repo, after: p.after, result });
        } catch (err) {
          log("error", "riffle.yml read failed", { message_id: messageId, error: String(err) });
          throw err;
        }
      }),
    );
  await Promise.all(loops);
  log("info", "installation worker stopped");
  process.exit(0);
}

main().catch((err) => {
  log("error", "installation worker crashed", { error: String(err) });
  process.exit(1);
});
