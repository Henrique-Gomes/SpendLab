/**
 * ClickHouse connection settings resolved from the environment.
 *
 * Kept separate from the client so `config.ts` (and every test that builds a
 * `SimoptConfig`) can name the settings without importing the ClickHouse client
 * package. This module has no I/O and no client dependency.
 */

import { DEFAULT_CLICKHOUSE_DATABASE } from "./ddl.js";

/** Environment variable holding the ClickHouse HTTP endpoint. */
export const CLICKHOUSE_URL_VAR = "CLICKHOUSE_URL";

/** Environment variable holding the target database. */
export const CLICKHOUSE_DATABASE_VAR = "CLICKHOUSE_DATABASE";

/** Environment variable holding the ClickHouse user. */
export const CLICKHOUSE_USER_VAR = "CLICKHOUSE_USER";

/** Environment variable holding the ClickHouse password. */
export const CLICKHOUSE_PASSWORD_VAR = "CLICKHOUSE_PASSWORD";

/** The endpoint Compose and `.env.example` publish (ClickHouse HTTP interface). */
export const DEFAULT_CLICKHOUSE_URL = "http://127.0.0.1:8123";

/** Connection settings, resolved from the environment or a test fixture. */
export interface ClickHouseSettings {
  /** `CLICKHOUSE_URL`; `undefined` means the store is unconfigured. */
  url: string | undefined;
  /** Target database; defaults to `spendlab`. */
  database: string;
  /** ClickHouse user; `undefined` lets the client use its `default` user. */
  username: string | undefined;
  /** Password; `undefined` means "no password". */
  password: string | undefined;
}

function readOptional(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

/**
 * Resolve the ClickHouse settings from the environment.
 *
 * An empty `CLICKHOUSE_URL` is "unconfigured", not "localhost": the service
 * reports the store down rather than guessing. The database always has a value
 * because it is part of the schema contract; the user and password stay optional
 * so a locally configured server without credentials still works.
 */
export function loadClickHouseSettings(
  env: NodeJS.ProcessEnv = process.env,
): ClickHouseSettings {
  return {
    url: readOptional(env, CLICKHOUSE_URL_VAR),
    database: readOptional(env, CLICKHOUSE_DATABASE_VAR) ?? DEFAULT_CLICKHOUSE_DATABASE,
    username: readOptional(env, CLICKHOUSE_USER_VAR),
    password: readOptional(env, CLICKHOUSE_PASSWORD_VAR),
  };
}
