/**
 * Simulator/optimizer service configuration.
 *
 * Every value comes from the environment so the same image runs locally and in
 * the target Compose stack. The stores are named explicitly: simopt owns
 * db-control and the ClickHouse analytics store, and talks to db-queue for queue
 * operations only. ClickHouse is the analytics store since phase 2 of
 * `adopt-clickhouse-analytics`; its settings are optional so a config literal
 * written before the swap still type-checks, and `loadConfig` resolves them from
 * the environment.
 */

import { loadClickHouseSettings, type ClickHouseSettings } from "./clickhouse/settings.js";

/** Local development port for the simulator/optimizer service. */
export const DEFAULT_PORT = 4020;

/** Loopback by default: neither service publishes ports in this phase. */
export const DEFAULT_HOST = "127.0.0.1";

/** Environment variable holding the control database URL (db-control). */
export const CONTROL_DATABASE_URL_VAR = "CONTROL_DATABASE_URL";

/** Environment variable holding the analytics database URL (db-analytics). */
export const ANALYTICS_DATABASE_URL_VAR = "ANALYTICS_DATABASE_URL";

/** Environment variable holding the queue database URL (db-queue, transport only). */
export const QUEUE_DATABASE_URL_VAR = "QUEUE_DATABASE_URL";

/**
 * Environment variable holding the ledger service base URL (`http://ledger:4010`).
 *
 * Simopt never reads `db-ledger`: it asks the ledger service for the transaction
 * totals lag is measured against. The URL is optional — an unset or unreachable
 * ledger reports the ledger as unknown and lag as `null` instead of failing
 * simopt's own health.
 */
export const LEDGER_URL_VAR = "LEDGER_URL";

export interface SimoptConfig {
  /** Interface the HTTP server binds to. */
  host: string;
  /** TCP port the HTTP server binds to. */
  port: number;
  /** db-control connection string; undefined when unset or empty. */
  controlDatabaseUrl: string | undefined;
  /**
   * The old Postgres analytics connection string.
   *
   * @deprecated Since `adopt-clickhouse-analytics` task 2.2 nothing in simopt
   * reads `db-analytics`: the analytics store is ClickHouse. The field is still
   * parsed so an existing deployment's environment keeps booting, and Compose
   * keeps the service until task 3.3 removes it.
   */
  analyticsDatabaseUrl?: string | undefined;
  /** db-queue connection string; undefined when unset or empty. */
  queueDatabaseUrl: string | undefined;
  /** Ledger service base URL (`LEDGER_URL`); undefined when unset or empty. */
  ledgerUrl: string | undefined;
  /**
   * ClickHouse settings (`CLICKHOUSE_URL`, `CLICKHOUSE_DATABASE`,
   * `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD`). Optional in the type so callers
   * that build a partial config keep compiling; an absent/empty URL means the
   * ClickHouse probe is not registered.
   */
  clickhouse?: ClickHouseSettings;
}

function readUrl(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

function readPort(env: NodeJS.ProcessEnv, fallback: number): number {
  const raw = env.PORT?.trim();
  if (!raw) {
    return fallback;
  }
  const port = Number.parseInt(raw, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PORT must be an integer between 1 and 65535, received "${raw}"`);
  }
  return port;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): SimoptConfig {
  return {
    host: env.HOST?.trim() || DEFAULT_HOST,
    port: readPort(env, DEFAULT_PORT),
    controlDatabaseUrl: readUrl(env, CONTROL_DATABASE_URL_VAR),
    analyticsDatabaseUrl: readUrl(env, ANALYTICS_DATABASE_URL_VAR),
    queueDatabaseUrl: readUrl(env, QUEUE_DATABASE_URL_VAR),
    ledgerUrl: readUrl(env, LEDGER_URL_VAR),
    clickhouse: loadClickHouseSettings(env),
  };
}
