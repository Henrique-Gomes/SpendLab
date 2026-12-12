/**
 * Store probes used by `GET /health`, plus the lazily connected Postgres pool
 * they and the read-only analytics statistics share.
 *
 * A probe is deliberately shallow: it runs `SELECT 1` against the store so the
 * health endpoint reports connectivity only. The queue probe checks that
 * db-queue accepts a Postgres connection; the pg-boss consumer lives in
 * `src/ingest/`. The dataset/watermark/lag reads are `src/analytics/stats.ts`.
 */

import { Pool } from "pg";

/** Reported status of a single store probe. */
export interface StoreStatus {
  /** Store key in the health body, e.g. `control`. */
  name: string;
  /** Environment variable that configures the store URL. */
  envVar: string;
  /** True when the probe query succeeded. */
  ok: boolean;
  /** Probe round trip in milliseconds. */
  latencyMs: number;
  /** Failure reason when `ok` is false. */
  error?: string;
}

/** A store the service depends on and can probe. */
export interface Store {
  name: string;
  envVar: string;
  check(): Promise<StoreStatus>;
  close(): Promise<void>;
}

const PROBE_QUERY = "SELECT 1";

/** Bound the connect and the probe query so a dead store fails fast. */
const PROBE_TIMEOUT_MS = 2_000;

const IDLE_TIMEOUT_MS = 10_000;

/** Clients per store: health probes are the only traffic on this pool. */
const POOL_SIZE = 2;

/** Tunables a read-only pool can override (see `src/analytics/stats.ts`). */
export interface PoolSettings {
  /** Pool client ceiling; defaults to `POOL_SIZE`. */
  max?: number;
  /** Client-side query timeout; defaults to `PROBE_TIMEOUT_MS`. */
  queryTimeoutMs?: number;
}

/** A connection pool that is created on first use and closable at shutdown. */
export interface LazyPool {
  /** The pool, created and cached on first call. Throws when the URL is unset. */
  get(): Pool;
  /** End the pool if it was ever created. Idempotent. */
  close(): Promise<void>;
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/**
 * Create a lazily connected Postgres pool.
 *
 * A missing URL is not a startup failure: the service still boots and health
 * reports that store as down, which is what a container without its database
 * should look like. Nothing connects until `get()` is called.
 */
export function createLazyPool(
  name: string,
  envVar: string,
  url: string | undefined,
  settings: PoolSettings = {},
): LazyPool {
  let pool: Pool | undefined;

  function get(): Pool {
    if (!url) {
      throw new Error(`${envVar} is not set`);
    }
    if (!pool) {
      pool = new Pool({
        connectionString: url,
        application_name: `spendlab-${name}`,
        max: settings.max ?? POOL_SIZE,
        connectionTimeoutMillis: PROBE_TIMEOUT_MS,
        idleTimeoutMillis: IDLE_TIMEOUT_MS,
        query_timeout: settings.queryTimeoutMs ?? PROBE_TIMEOUT_MS,
      });
      // An idle client error must not crash the process; the next query
      // reports the failure instead.
      pool.on("error", () => {});
    }
    return pool;
  }

  return {
    get,
    async close(): Promise<void> {
      const active = pool;
      pool = undefined;
      if (active) {
        await active.end();
      }
    },
  };
}

/** Create a Postgres store probe for `GET /health`. */
export function createPostgresStore(
  name: string,
  envVar: string,
  url: string | undefined,
): Store {
  const pool = createLazyPool(name, envVar, url);

  return {
    name,
    envVar,
    async check(): Promise<StoreStatus> {
      const startedAt = performance.now();
      try {
        await pool.get().query(PROBE_QUERY);
        return {
          name,
          envVar,
          ok: true,
          latencyMs: Math.round(performance.now() - startedAt),
        };
      } catch (error) {
        return {
          name,
          envVar,
          ok: false,
          latencyMs: Math.round(performance.now() - startedAt),
          error: describeError(error),
        };
      }
    },
    close: () => pool.close(),
  };
}
