// Postgres for the dashboard and the installation worker. Every query runs inside withTenant, which
// opens a transaction and sets app.tenant_id for that transaction only, so row-level security
// (infra/db/migrations, ADR 0025) decides what the query sees. There is no way to query without a
// tenant: a forgotten tenant would see nothing anyway (riffle_current_tenant() is NULL), but here it
// is refused before a connection is taken.
//
// In the cluster the Cloud SQL Proxy sidecar listens on 127.0.0.1:5432 and logs in with the pod's
// Google account (IAM), so there is no password. The chart sets DB_HOST, DB_PORT and DB_USER;
// riffle-platform-settings sets DB_NAME. The same names as the scorer (services/scorer/scorer/store.py).
import { Pool, type QueryResultRow } from "pg";

export type Query = <R extends QueryResultRow = QueryResultRow>(
  text: string,
  values?: unknown[],
) => Promise<R[]>;

/** The part of pg's PoolClient the helper uses; tests pass a fake. */
export interface Client {
  query(text: string, values?: unknown[]): Promise<{ rows: QueryResultRow[] }>;
  release(err?: Error | boolean): void;
}

export interface Connector {
  connect(): Promise<Client>;
}

/** GitHub App installation id, as in contracts/score_result.schema.json (tenant_id). */
export const TENANT_ID = /^[1-9][0-9]{0,19}$/;

export function isTenantId(v: unknown): v is string {
  return typeof v === "string" && TENANT_ID.test(v);
}

let pool: Pool | undefined;

export function poolFromEnv(env: NodeJS.ProcessEnv = process.env): Pool {
  if (!env.DB_USER || !env.DB_NAME) throw new Error("DB_USER and DB_NAME are required");
  return new Pool({
    host: env.DB_HOST ?? "127.0.0.1",
    port: Number(env.DB_PORT ?? "5432"),
    user: env.DB_USER,
    database: env.DB_NAME,
    password: env.DB_PASSWORD || undefined, // empty in the cluster: the proxy logs in with IAM
    ssl: env.DB_SSLMODE === "require" ? { rejectUnauthorized: false } : undefined,
    max: Number(env.DB_POOL_MAX ?? "5"),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 10_000,
  });
}

export function getPool(): Connector {
  pool ??= poolFromEnv();
  return pool as unknown as Connector;
}

export interface TenantOptions {
  /** The dashboard only reads: a read-only transaction refuses writes even if a query tried one. */
  readOnly?: boolean;
  connector?: Connector;
}

/**
 * Run fn in one transaction scoped to a tenant:
 *   BEGIN [READ ONLY]; SELECT set_config('app.tenant_id', $1, true); ...fn...; COMMIT
 * set_config(..., true) is SET LOCAL with a bind parameter (SET itself takes no parameters), so the
 * setting ends with the transaction and never leaks to the next user of the pooled connection.
 * On any error the transaction is rolled back and the connection is discarded.
 */
export async function withTenant<T>(
  tenantId: string,
  fn: (q: Query) => Promise<T>,
  opts: TenantOptions = {},
): Promise<T> {
  if (!isTenantId(tenantId)) throw new Error(`invalid tenant id: ${JSON.stringify(tenantId)}`);
  const client = await (opts.connector ?? getPool()).connect();
  const q: Query = async (text, values) => (await client.query(text, values)).rows as never;
  let failed: Error | undefined;
  try {
    await client.query(opts.readOnly ? "BEGIN READ ONLY" : "BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const out = await fn(q);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    failed = e instanceof Error ? e : new Error(String(e));
    try {
      await client.query("ROLLBACK");
    } catch {
      // The connection is broken; it is discarded below.
    }
    throw e;
  } finally {
    client.release(failed);
  }
}

