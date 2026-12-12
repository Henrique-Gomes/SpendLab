/**
 * ClickHouse test support for the integration suites.
 *
 * The suites need a real server (the merge behavior, `FINAL` dedupe, and the
 * typed mapper are exactly what they exist to prove) but must never touch the
 * sandbox database. They take a dedicated database from the environment:
 *
 *   CLICKHOUSE_TEST_URL=http://127.0.0.1:8123
 *   CLICKHOUSE_TEST_DATABASE=spendlab_test
 *
 * The support bootstraps that database idempotently (`bootstrapClickHouse`, the
 * same code path `npm run clickhouse:bootstrap` and Compose init use), hands the
 * suites a settings object and an executor for direct assertions, and can
 * truncate both tables between cases. Bootstrapping the production `spendlab`
 * database is refused: every suite truncates what it opens.
 */

import { createClickHouseConnection } from "./client.js";
import {
  DEFAULT_CLICKHOUSE_DATABASE,
  qualifiedFeatureTable,
  qualifiedIngestStateTable,
  qualifiedOutcomeIngestStateTable,
  qualifiedOutcomeTable,
} from "./ddl.js";
import {
  createClickHouseQueryExecutor,
  type ClickHouseQueryExecutor,
} from "./executor.js";
import { bootstrapClickHouse, CLICKHOUSE_ADMIN_DATABASE } from "./bootstrap.js";
import type { ClickHouseSettings } from "./settings.js";

/** A bootstrapped test database plus the handles a suite needs. */
export interface TestClickHouse {
  settings: ClickHouseSettings;
  executor: ClickHouseQueryExecutor;
  /** Close the suite's data connection. */
  close(): Promise<void>;
}

/** The URL the suites read; `undefined` means "skip the suite". */
export function testClickHouseUrl(): string | undefined {
  const value = process.env.CLICKHOUSE_TEST_URL?.trim();
  return value === undefined || value.length === 0 ? undefined : value;
}

/** The database the suites create and truncate; defaults to `spendlab_test`. */
export function testClickHouseDatabase(): string {
  const value = process.env.CLICKHOUSE_TEST_DATABASE?.trim();
  return value === undefined || value.length === 0 ? "spendlab_test" : value;
}

/**
 * Settings for a test run.
 *
 * The Compose development user/password are the defaults so a host run against
 * the running service needs only `CLICKHOUSE_TEST_URL`.
 */
export function testClickHouseSettings(): ClickHouseSettings {
  const url = testClickHouseUrl();
  const configured = url !== undefined;
  return {
    url,
    database: testClickHouseDatabase(),
    username: process.env.CLICKHOUSE_USER?.trim() || (configured ? "spendlab" : undefined),
    password: process.env.CLICKHOUSE_PASSWORD?.trim() || (configured ? "spendlab" : undefined),
  };
}

/**
 * Bootstrap the test database and connect to it.
 *
 * Throws with the environment variable name when the URL is unset, so a suite
 * that forgot its guard fails loudly instead of silently testing nothing.
 */
export async function openTestClickHouse(): Promise<TestClickHouse> {
  const settings = testClickHouseSettings();
  if (settings.url === undefined) {
    throw new Error("CLICKHOUSE_TEST_URL is not set");
  }
  if (settings.database === DEFAULT_CLICKHOUSE_DATABASE) {
    throw new Error(
      `refusing to run a destructive test suite against the "${DEFAULT_CLICKHOUSE_DATABASE}" database; ` +
        "set CLICKHOUSE_TEST_DATABASE to a disposable one (e.g. spendlab_test)",
    );
  }

  const admin = createClickHouseConnection(
    { ...settings, database: CLICKHOUSE_ADMIN_DATABASE },
    { application: "spendlab-test-bootstrap", requestTimeoutMs: 30_000 },
  );
  try {
    await bootstrapClickHouse(createClickHouseQueryExecutor(admin.get()), settings.database);
  } finally {
    await admin.close();
  }

  const connection = createClickHouseConnection(settings, {
    application: "spendlab-test",
    requestTimeoutMs: 60_000,
  });
  return {
    settings,
    executor: createClickHouseQueryExecutor(connection.get()),
    close: () => connection.close(),
  };
}

/** Empty every analytics table; the suites build their own state per case. */
export async function truncateAnalytics(ch: TestClickHouse): Promise<void> {
  await ch.executor.command(`TRUNCATE TABLE IF EXISTS ${qualifiedFeatureTable(ch.settings.database)}`);
  await ch.executor.command(`TRUNCATE TABLE IF EXISTS ${qualifiedOutcomeTable(ch.settings.database)}`);
  await ch.executor.command(
    `TRUNCATE TABLE IF EXISTS ${qualifiedIngestStateTable(ch.settings.database)}`,
  );
  await ch.executor.command(
    `TRUNCATE TABLE IF EXISTS ${qualifiedOutcomeIngestStateTable(ch.settings.database)}`,
  );
}
