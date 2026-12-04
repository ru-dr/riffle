// The installation worker (deployment app-installations, service account app-github): reads installation-events (subscription app-installation-events)
// and keeps the tenants and repos rows in step with GitHub (worker/installations.ts). Bundled by
// `bun run build:worker` to dist/worker.mjs and run in the same image as the dashboard:
//   node worker.mjs
// Settings: PUBSUB_PROJECT_ID and SUBSCRIPTION_APP_INSTALLATION_EVENTS (riffle-platform-settings),
// DB_* as for the dashboard (lib/db.ts). Logs are JSON lines on stdout.
import { applyEvent, parseEvent } from "./installations";
import { handleBatch, Subscription } from "./pubsub";

function log(level: string, msg: string, fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ level, msg, time: new Date().toISOString(), ...fields }));
}

async function main() {
  const project = process.env.PUBSUB_PROJECT_ID;
  const subscription = process.env.SUBSCRIPTION_APP_INSTALLATION_EVENTS;
  if (!project || !subscription) throw new Error("PUBSUB_PROJECT_ID and SUBSCRIPTION_APP_INSTALLATION_EVENTS are required");
  const sub = new Subscription(project, subscription);
  const stop = new AbortController();
  for (const s of ["SIGTERM", "SIGINT"] as const) process.on(s, () => stop.abort());
  log("info", "installation worker started", { subscription });

  let backoff = 1000;
  while (!stop.signal.aborted) {
    try {
      const batch = await sub.pull(10, stop.signal);
      const { ack, nack } = await handleBatch(batch, async (body, m) => {
        try {
          const e = parseEvent(body);
          const result = await applyEvent(e);
          log("info", "installation event applied", {
            delivery_id: e.delivery_id,
            tenant_id: e.tenant_id,
            action: e.action,
            result,
          });
        } catch (err) {
          log("error", "installation event failed", { message_id: m.messageId, error: String(err) });
          throw err;
        }
      });
      await sub.ack(ack);
      await sub.nack(nack);
      backoff = 1000;
    } catch (err) {
      if (stop.signal.aborted) break;
      log("error", "pull failed", { error: String(err), retry_ms: backoff });
      await new Promise((r) => setTimeout(r, backoff));
      backoff = Math.min(backoff * 2, 60_000);
    }
  }
  log("info", "installation worker stopped");
  process.exit(0);
}

main().catch((err) => {
  log("error", "installation worker crashed", { error: String(err) });
  process.exit(1);
});
