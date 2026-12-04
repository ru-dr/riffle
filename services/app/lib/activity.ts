// A PR's activity log: what each service logged for each of its score deliveries, from Loki.
// The services write one JSON object per line with delivery_id (intake: Go slog; pr-miner, scorer,
// app-github: Python's JsonFormatter); Alloy ships them to Loki with the labels namespace, service,
// pod, container and level (infra/k8s/apps/staging/12-alloy.yaml). parseLine and buildTimeline are
// pure and tested (tests/activity.test.ts); queryActivity takes the fetch to use.

export interface LogEntry {
  /** Loki's timestamp, Unix nanoseconds as a string. */
  ts: string;
  line: string;
  labels: Record<string, string>;
}

export type StepKind = "webhook" | "mined" | "scored" | "check" | "other";
export type StepLevel = "info" | "warning" | "error";

export interface Step {
  at: Date;
  service: string;
  kind: StepKind;
  title: string;
  detail: string | null;
  level: StepLevel;
}

/** "4f2c...-uuid:12" → "4f2c...-uuid": intake logs the webhook's own id; one event per PR appends :<pr>. */
export function baseDeliveryId(id: string): string {
  return id.split(":")[0];
}

/** Delivery ids as in contracts/score_result.schema.json; anything else is never put in a query. */
export const DELIVERY_ID = /^[A-Za-z0-9-]{1,64}(:[1-9][0-9]{0,9})?$/;

type Json = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" && v ? v : null);
const num = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" && v && !isNaN(+v) ? +v : null);

function level(o: Json): StepLevel {
  const l = String(o.level ?? "").toLowerCase();
  if (l.startsWith("warn")) return "warning";
  if (l.startsWith("err") || l === "critical" || l === "fatal") return "error";
  return "info";
}

function service(o: Json, labels: Record<string, string>): string {
  return labels.service || str(o.service) || (str(o.logger)?.split(".")[0] ?? "") || labels.container || "unknown";
}

const short = (sha: unknown) => (typeof sha === "string" ? sha.slice(0, 7) : null);
const join = (...parts: (string | null | undefined | false)[]) => parts.filter(Boolean).join(" · ") || null;

/**
 * One log line as a step, or null if it is not JSON or belongs to another PR of the same delivery
 * (a check-suite webhook names several PRs; each gets its own :<pr> event).
 */
export function parseLine(entry: LogEntry, prNumber?: number): Step | null {
  let o: Json;
  try {
    const v = JSON.parse(entry.line);
    if (!v || typeof v !== "object" || Array.isArray(v)) return null;
    o = v as Json;
  } catch {
    return null;
  }
  const pr = num(o.pr_number);
  if (prNumber !== undefined && pr !== null && pr !== prNumber) return null;
  const msg = str(o.msg) ?? str(o.message) ?? "";
  const svc = service(o, entry.labels);
  const at = new Date(Number(BigInt(entry.ts) / 1_000_000n));
  const step = (kind: StepKind, title: string, detail: string | null = null, lv: StepLevel = level(o)): Step => ({
    at,
    service: svc,
    kind,
    title,
    detail,
    level: lv,
  });

  if (msg === "webhook") {
    const result = str(o.result);
    const ms = num(o.duration_ms);
    const took = ms !== null ? `${ms} ms` : null;
    switch (result) {
      case "published":
        return step("webhook", "Webhook received and published", join(str(o.event), took), "info");
      case "duplicate":
        return step("webhook", "Webhook redelivered: already handled", join(str(o.event), took), "info");
      case "in_flight":
        return step("webhook", "Webhook redelivered while in flight", join(str(o.event), took), "info");
      case "ignored":
        return step("webhook", "Webhook ignored", join(str(o.event), str(o.reason)), "info");
      case "publish_failed":
        return step("webhook", "Webhook not published: GitHub will retry", took, "error");
      case "rejected":
        return step("webhook", "Webhook rejected", str(o.reason), "error");
      default:
        return step("webhook", "Webhook received", join(str(o.event), result, took));
    }
  }
  if (msg === "publish failed") return step("webhook", "Publish to Pub/Sub failed", str(o.error), "error");

  if (msg === "published") return step("mined", "Features mined and published", join(short(o.head_sha), o.miner_version ? `miner ${o.miner_version}` : null));
  if (msg === "already published: published again") return step("mined", "Features published again (redelivery)");
  if (msg.startsWith("mining failed")) return step("mined", msg.includes("unranked") ? "Mining failed: PR stays unranked" : "Mining failed: retrying", str(o.error));
  if (msg.startsWith("skipped")) return step("mined", "Not mined", msg.replace(/^skipped_/, "").replace(/_/g, " "));
  if (msg === "not published: redelivering") return step("mined", "Features not published: retrying", null, "warning");

  if (msg === "scored") {
    const result = str(o.result);
    return step(
      "scored",
      result === "ranked" ? "Scored and ranked" : "Scored, not ranked",
      join(result !== "ranked" && result?.replace(/_/g, " "), str(o.rank_band)?.replace(/_/g, " "), str(o.model_version)),
    );
  }
  if (msg === "already scored: republished") return step("scored", "Already scored: result published again");
  if (msg.startsWith("scoring failed")) return step("scored", msg.includes("unranked") ? "Scoring failed: stored unranked" : "Scoring failed: retrying");
  if (msg.startsWith("invalid input")) return step("scored", "Invalid features", msg.replace(/^invalid input:\s*/, ""));
  if (msg === "not stored or not published: redelivering") return step("scored", "Result not stored: retrying", null, "warning");

  if (msg.startsWith("check run ") && msg !== "check run not posted: redelivering") {
    const outcome = msg.slice("check run ".length);
    const title =
      outcome === "created" ? "Check run created on GitHub" : outcome === "updated" ? "Check run updated on GitHub" : outcome === "stale" ? "Check run kept: a newer result is shown" : `Check run ${outcome}`;
    return step("check", title, str(o.rank_band)?.replace(/_/g, " ") ?? str(o.unranked_reason)?.replace(/_/g, " ") ?? null);
  }
  if (msg === "check run not posted: redelivering") return step("check", "Check run not posted: retrying", null, "warning");
  if (msg.startsWith("rate limited")) return step("check", "Rate limited by GitHub: retrying", null, "warning");
  if (msg.startsWith("GitHub unavailable")) return step("check", "GitHub unavailable: retrying", null, "warning");
  if (msg.startsWith("GitHub refused")) return step("check", "GitHub refused the check run", str(o.error), "error");

  return msg ? step("other", msg, null) : null;
}

export interface DeliveryTimeline {
  deliveryId: string;
  steps: (Step & { sincePrevMs: number | null })[];
  startedAt: Date;
  /** First step to last. */
  totalMs: number;
}

/**
 * Each delivery's steps in time order with the time since the previous step; deliveries newest
 * first. Lines seen twice (overlapping queries) count once.
 */
export function buildTimeline(byDelivery: Map<string, LogEntry[]>, prNumber?: number): DeliveryTimeline[] {
  const out: DeliveryTimeline[] = [];
  for (const [deliveryId, entries] of byDelivery) {
    const seen = new Set<string>();
    const steps: Step[] = [];
    for (const e of entries) {
      const k = `${e.ts}\0${e.line}`;
      if (seen.has(k)) continue;
      seen.add(k);
      const s = parseLine(e, prNumber);
      if (s) steps.push(s);
    }
    if (!steps.length) continue;
    steps.sort((a, b) => a.at.getTime() - b.at.getTime());
    const first = steps[0].at.getTime();
    out.push({
      deliveryId,
      startedAt: steps[0].at,
      totalMs: steps[steps.length - 1].at.getTime() - first,
      steps: steps.map((s, i) => ({ ...s, sincePrevMs: i === 0 ? null : s.at.getTime() - steps[i - 1].at.getTime() })),
    });
  }
  return out.sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime());
}

export type ActivityResult =
  | { ok: true; timelines: DeliveryTimeline[] }
  | { ok: false; reason: "not_configured" | "unreachable" };

interface LokiResponse {
  status?: string;
  data?: { result?: { stream?: Record<string, string>; values?: [string, string][] }[] };
}

export const ACTIVITY_DAYS = 7;
export const ACTIVITY_DELIVERIES = 10;

/** The LogQL for one delivery. Only ids that match DELIVERY_ID get here, so nothing needs escaping. */
export function logql(deliveryId: string): string {
  return `{namespace=~"riffle-.*"} |= "${baseDeliveryId(deliveryId)}"`;
}

/**
 * Ask Loki for the last ACTIVITY_DAYS days of each delivery's lines (the newest ACTIVITY_DELIVERIES
 * deliveries), in parallel. Fails soft: if every query fails, the result says unreachable.
 */
export async function queryActivity(
  lokiUrl: string | undefined,
  deliveryIds: string[],
  opts: { prNumber?: number; now?: Date; fetch?: typeof fetch; timeoutMs?: number } = {},
): Promise<ActivityResult> {
  if (!lokiUrl) return { ok: false, reason: "not_configured" };
  const f = opts.fetch ?? fetch;
  const now = opts.now ?? new Date();
  const endNs = BigInt(now.getTime()) * 1_000_000n;
  const startNs = endNs - BigInt(ACTIVITY_DAYS * 86400) * 1_000_000_000n;
  const ids = [...new Set(deliveryIds.filter((d) => DELIVERY_ID.test(d)))].slice(0, ACTIVITY_DELIVERIES);
  const base = lokiUrl.replace(/\/+$/, "");
  let failures = 0;
  const byDelivery = new Map<string, LogEntry[]>();
  await Promise.all(
    ids.map(async (id) => {
      const u = new URL(`${base}/loki/api/v1/query_range`);
      u.searchParams.set("query", logql(id));
      u.searchParams.set("start", startNs.toString());
      u.searchParams.set("end", endNs.toString());
      u.searchParams.set("limit", "200");
      u.searchParams.set("direction", "forward");
      try {
        const r = await f(u.toString(), { cache: "no-store", signal: AbortSignal.timeout(opts.timeoutMs ?? 4000) });
        if (!r.ok) throw new Error(`loki ${r.status}`);
        const body = (await r.json()) as LokiResponse;
        const entries: LogEntry[] = [];
        for (const s of body.data?.result ?? []) {
          for (const [ts, line] of s.values ?? []) entries.push({ ts, line, labels: s.stream ?? {} });
        }
        byDelivery.set(id, entries);
      } catch {
        failures++;
      }
    }),
  );
  if (ids.length > 0 && failures === ids.length) return { ok: false, reason: "unreachable" };
  return { ok: true, timelines: buildTimeline(byDelivery, opts.prNumber) };
}
