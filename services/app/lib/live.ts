// The live queue's server half: one LISTEN queue_changed connection per server process, fanned out to the open
// event streams of the installation each event names. Events carry ids only (the trigger in
// infra/db/migrations/20261214000001_queue_changed_notify.sql); a page re-reads the queue through row-level security.
// Fail open: when the connection cannot be made the stream says so and the page falls back to polling.
import { Client } from "pg";
import { isTenantId } from "./db";

export const QUEUE_CHANNEL = "queue_changed";
export const KINDS = ["opened", "scored", "closed"] as const;
export type QueueKind = (typeof KINDS)[number];

export interface QueueEvent {
  tenant: string;
  repo: string;
  pr: number;
  kind: QueueKind;
}

const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

/** A notification payload as the trigger writes it; null for anything else. */
export function parseQueueEvent(payload: string | undefined | null): QueueEvent | null {
  if (!payload || payload.length > 1000) return null;
  let v: unknown;
  try {
    v = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!v || typeof v !== "object") return null;
  const { tenant, repo, pr, kind } = v as Record<string, unknown>;
  const t = typeof tenant === "number" ? String(tenant) : tenant;
  if (!isTenantId(t) || typeof repo !== "string" || !REPO.test(repo)) return null;
  if (typeof pr !== "number" || !Number.isInteger(pr) || pr <= 0) return null;
  if (typeof kind !== "string" || !(KINDS as readonly string[]).includes(kind)) return null;
  return { tenant: t, repo, pr, kind: kind as QueueKind };
}

export type Listener = (e: QueueEvent | { kind: "resync" }) => void;

/** What the hub needs of a Postgres connection; tests pass a fake. */
export interface Source {
  connect(): Promise<void>;
  query(text: string): Promise<unknown>;
  on(event: "notification", fn: (m: { channel: string; payload?: string }) => void): unknown;
  on(event: "error" | "end", fn: (e?: Error) => void): unknown;
  end(): Promise<void>;
}

/**
 * Subscribers by tenant. Each event goes only to the subscribers of the tenant it names. The connection opens on
 * the first subscriber, closes when the last one leaves, and reconnects with backoff while anyone listens; after a
 * reconnect every subscriber gets "resync", since events may have been missed.
 */
export class Hub {
  private subs = new Map<string, Set<Listener>>();
  private source: Source | null = null;
  private connecting: Promise<boolean> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private failures = 0;

  constructor(
    private readonly make: () => Source,
    private readonly backoff = (n: number) => Math.min(30_000, 1_000 * 2 ** n),
  ) {}

  /** Start receiving one tenant's events. Resolves false when the database cannot be listened to now. */
  async subscribe(tenant: string, fn: Listener): Promise<{ ok: boolean; unsubscribe: () => void }> {
    if (!isTenantId(tenant)) throw new Error("invalid tenant id");
    let set = this.subs.get(tenant);
    if (!set) this.subs.set(tenant, (set = new Set()));
    set.add(fn);
    const unsubscribe = () => {
      const s = this.subs.get(tenant);
      if (!s) return;
      s.delete(fn);
      if (s.size === 0) this.subs.delete(tenant);
      if (this.subs.size === 0) this.close();
    };
    const ok = await this.ensure();
    return { ok, unsubscribe };
  }

  /** Subscribers right now, by tenant (for tests and health). */
  count(tenant?: string): number {
    if (tenant) return this.subs.get(tenant)?.size ?? 0;
    let n = 0;
    for (const s of this.subs.values()) n += s.size;
    return n;
  }

  /** Hand one notification to the subscribers of the tenant it names. */
  dispatch(payload: string | undefined): void {
    const e = parseQueueEvent(payload);
    if (!e) return;
    for (const fn of this.subs.get(e.tenant) ?? []) {
      try {
        fn(e);
      } catch {
        // One broken stream never stops the others.
      }
    }
  }

  private ensure(): Promise<boolean> {
    if (this.source) return Promise.resolve(true);
    this.connecting ??= this.open().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async open(): Promise<boolean> {
    const src = this.make();
    try {
      await src.connect();
      await src.query(`LISTEN ${QUEUE_CHANNEL}`);
    } catch {
      src.end().catch(() => {});
      this.schedule();
      return false;
    }
    if (this.subs.size === 0) {
      await src.end().catch(() => {});
      return false;
    }
    const wasDown = this.failures > 0;
    this.failures = 0;
    this.source = src;
    src.on("notification", (m) => {
      if (m.channel === QUEUE_CHANNEL) this.dispatch(m.payload);
    });
    const lost = () => {
      if (this.source !== src) return;
      this.source = null;
      src.end().catch(() => {});
      this.schedule();
    };
    src.on("error", lost);
    src.on("end", lost);
    if (wasDown) this.broadcast({ kind: "resync" });
    return true;
  }

  private schedule() {
    if (this.retry || this.subs.size === 0) return;
    const wait = this.backoff(this.failures++);
    this.retry = setTimeout(() => {
      this.retry = null;
      if (this.subs.size > 0) void this.ensure();
    }, wait);
  }

  private broadcast(e: { kind: "resync" }) {
    for (const set of this.subs.values()) for (const fn of set) fn(e);
  }

  private close() {
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.failures = 0;
    const src = this.source;
    this.source = null;
    src?.end().catch(() => {});
  }
}

/** A dedicated connection for LISTEN (a pooled one would be handed to other queries). */
export function sourceFromEnv(env: NodeJS.ProcessEnv = process.env): Source {
  if (!env.DB_USER || !env.DB_NAME) throw new Error("DB_USER and DB_NAME are required");
  return new Client({
    host: env.DB_HOST ?? "127.0.0.1",
    port: Number(env.DB_PORT ?? "5432"),
    user: env.DB_USER,
    database: env.DB_NAME,
    password: env.DB_PASSWORD || undefined,
    ssl: env.DB_SSLMODE === "require" ? { rejectUnauthorized: false } : undefined,
    connectionTimeoutMillis: 5_000,
    keepAlive: true,
  }) as unknown as Source;
}

const g = globalThis as { __riffleHub?: Hub };
/** The process's hub (kept on globalThis so dev reloads do not open a second connection). */
export function hub(): Hub {
  g.__riffleHub ??= new Hub(() => sourceFromEnv());
  return g.__riffleHub;
}

/** One server-sent event. */
export function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export const HEARTBEAT_MS = 25_000;
