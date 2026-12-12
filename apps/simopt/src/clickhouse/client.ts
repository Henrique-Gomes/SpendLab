/**
 * ClickHouse connection, health probe, and the small query seam the bootstrap
 * uses.
 *
 * The store is the analytics backend since phase 2 of `adopt-clickhouse-analytics`:
 * the feature store (`src/ingest/clickhouse-store.ts`), every feature read
 * (`src/sim/clickhouse-analytics.ts`), the pipeline state
 * (`src/analytics/stats.ts`), and the reset (`src/admin/analytics.ts`) all use
 * this connection factory. This module owns the connection, the connectivity
 * probe `/health` reports, the bootstrap's executor, and the query/insert
 * executor the analytics modules share.
 *
 * The connection is lazy for the same reason the Postgres pools are: a service
 * with a missing or unreachable ClickHouse still boots and answers `/health`,
 * reporting the store down instead of failing to start.
 */

import { createClient, type ClickHouseClient } from "@clickhouse/client";
import type { Store, StoreStatus } from "../stores.js";
import {
  CLICKHOUSE_URL_VAR,
  type ClickHouseSettings,
} from "./settings.js";

/** Health-store key for ClickHouse. */
export const CLICKHOUSE_STORE_NAME = "clickhouse";

/** Bound a health probe so a hung store fails fast, like the Postgres probes. */
export const CLICKHOUSE_PROBE_TIMEOUT_MS = 2_000;

/** Default client request budget; a caller may override it per connection. */
export const CLICKHOUSE_REQUEST_TIMEOUT_MS = 10_000;

/** A bounded connectivity answer, shaped like the Postgres store probes. */
export interface ClickHouseHealth {
  ok: boolean;
  latencyMs: number;
  error?: string;
}

/** The lazily connected client plus its probe and shutdown path. */
export interface ClickHouseConnection {
  /** True when `CLICKHOUSE_URL` is set. */
  readonly configured: boolean;
  /** The target database (not necessarily reachable yet). */
  readonly database: string;
  /** The client, created on first use. Throws when the URL is unset. */
  get(): ClickHouseClient;
  /** `SELECT 1` against the server, bounded by {@link CLICKHOUSE_PROBE_TIMEOUT_MS}. */
  ping(): Promise<ClickHouseHealth>;
  /** Close the client if it was ever created. Idempotent. */
  close(): Promise<void>;
}

export interface ClickHouseConnectionOptions {
  /** Client application name reported to the server. */
  application?: string;
  /** Per-request budget; defaults to {@link CLICKHOUSE_REQUEST_TIMEOUT_MS}. */
  requestTimeoutMs?: number;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Create the lazily connected ClickHouse client.
 *
 * Nothing connects until `get()` or `ping()` is called, so building the service
 * is side-effect free and a missing store is a health answer, not a boot failure.
 */
export function createClickHouseConnection(
  settings: ClickHouseSettings,
  options: ClickHouseConnectionOptions = {},
): ClickHouseConnection {
  let client: ClickHouseClient | undefined;

  function get(): ClickHouseClient {
    if (settings.url === undefined || settings.url.length === 0) {
      throw new Error(`${CLICKHOUSE_URL_VAR} is not set`);
    }
    if (client === undefined) {
      client = createClient({
        url: settings.url,
        database: settings.database,
        application: options.application ?? "spendlab-simopt",
        request_timeout: options.requestTimeoutMs ?? CLICKHOUSE_REQUEST_TIMEOUT_MS,
        clickhouse_settings: {
          // JSON output quotes Int64 by default. The typed mapper reads cents
          // and counts as numbers, and every value in this schema is far below
          // 2^53, so ask for bare numbers instead of strings.
          output_format_json_quote_64bit_integers: 0,
        },
        ...(settings.username === undefined ? {} : { username: settings.username }),
        ...(settings.password === undefined ? {} : { password: settings.password }),
      });
    }
    return client;
  }

  async function ping(): Promise<ClickHouseHealth> {
    const startedAt = performance.now();
    try {
      // `select: true` runs `SELECT 1` instead of the unauthenticated `/ping`
      // endpoint: connectivity, credentials, and query permission in one round
      // trip — the same thing the Postgres probes prove.
      const result = await get().ping({
        select: true,
        abort_signal: AbortSignal.timeout(CLICKHOUSE_PROBE_TIMEOUT_MS),
      });
      if (!result.success) {
        return {
          ok: false,
          latencyMs: Math.round(performance.now() - startedAt),
          error: describeError(result.error),
        };
      }
      return { ok: true, latencyMs: Math.round(performance.now() - startedAt) };
    } catch (error) {
      return {
        ok: false,
        latencyMs: Math.round(performance.now() - startedAt),
        error: describeError(error),
      };
    }
  }

  async function close(): Promise<void> {
    const active = client;
    client = undefined;
    if (active !== undefined) {
      await active.close();
    }
  }

  return {
    configured: settings.url !== undefined && settings.url.length > 0,
    database: settings.database,
    get,
    ping,
    close,
  };
}

/** The health probe contract the route consumes. */
export interface ClickHouseStore extends Store {
  readonly configured: boolean;
}

/** Create the ClickHouse entry the health route probes. */
export function createClickHouseStore(
  settings: ClickHouseSettings,
  options: ClickHouseConnectionOptions = {},
): ClickHouseStore {
  const connection = createClickHouseConnection(settings, options);

  return {
    name: CLICKHOUSE_STORE_NAME,
    envVar: CLICKHOUSE_URL_VAR,
    configured: connection.configured,
    async check(): Promise<StoreStatus> {
      const health = await connection.ping();
      return {
        name: CLICKHOUSE_STORE_NAME,
        envVar: CLICKHOUSE_URL_VAR,
        ok: health.ok,
        latencyMs: health.latencyMs,
        ...(health.error === undefined ? {} : { error: health.error }),
      };
    },
    close: () => connection.close(),
  };
}

/**
 * The statement seam the bootstrap uses.
 *
 * It exists so `bootstrapClickHouse` is unit-testable without a server: the real
 * implementation below adapts a `ClickHouseClient`, and a test supplies an
 * in-memory fake.
 */
export interface ClickHouseExecutor {
  /** Run DDL (or any statement whose response is not read). */
  command(statement: string): Promise<void>;
  /** Run a `SELECT` with typed parameters and return its `JSONEachRow` rows. */
  query<Row>(statement: string, params?: Record<string, unknown>): Promise<Row[]>;
}

/** Adapt a live client to {@link ClickHouseExecutor}. */
export function createClickHouseExecutor(client: ClickHouseClient): ClickHouseExecutor {
  return {
    async command(statement: string): Promise<void> {
      await client.command({ query: statement });
    },
    async query<Row>(
      statement: string,
      params?: Record<string, unknown>,
    ): Promise<Row[]> {
      const result = await client.query({
        query: statement,
        ...(params === undefined ? {} : { query_params: params }),
        format: "JSONEachRow",
      });
      return (await result.json<Row>()) as Row[];
    },
  };
}
