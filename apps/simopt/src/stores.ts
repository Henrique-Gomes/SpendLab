/**
 * Store probes used by `GET /health`.
 *
 * A probe is deliberately shallow: it runs `SELECT 1` against the store so the
 * health endpoint reports connectivity only. The queue probe checks that
 * db-queue accepts a Postgres connection; the pg-boss consumer lives in
 * `src/ingest/` and its watermark/lag reporting is still task 4.5.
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

/** Clients per store: health probes are the only traffic in this phase. */
const POOL_SIZE = 2;

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/**
 * Create a lazily connected Postgres store probe.
 *
 * A missing URL is not a startup failure: the service still boots and health
 * reports that store as down, which is what a container without its database
 * should look like.
 */
export function createPostgresStore(
  name: string,
  envVar: string,
  url: string | undefined,
): Store {
  let pool: Pool | undefined;

  function getPool(): Pool {
    if (!url) {
      throw new Error(`${envVar} is not set`);
    }
    if (!pool) {
      pool = new Pool({
        connectionString: url,
        application_name: `spendlab-${name}`,
        max: POOL_SIZE,
        connectionTimeoutMillis: PROBE_TIMEOUT_MS,
        idleTimeoutMillis: IDLE_TIMEOUT_MS,
        query_timeout: PROBE_TIMEOUT_MS,
      });
      // An idle client error must not crash the process; the next probe
      // reports the failure instead.
      pool.on("error", () => {});
    }
    return pool;
  }

  return {
    name,
    envVar,
    async check(): Promise<StoreStatus> {
      const startedAt = performance.now();
      try {
        await getPool().query(PROBE_QUERY);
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
    async close(): Promise<void> {
      const active = pool;
      pool = undefined;
      if (active) {
        await active.end();
      }
    },
  };
}
