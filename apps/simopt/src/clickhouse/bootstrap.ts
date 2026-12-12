/**
 * Idempotent ClickHouse bootstrap: create the database and the
 * `policy_feature_rows` table, then verify the schema that is there.
 *
 * It is the same code path for the Compose one-shot `init` service and for an
 * operator:
 *
 * ```bash
 * npm run clickhouse:bootstrap
 * ```
 *
 * Running it twice is harmless by construction: both statements are
 * `IF NOT EXISTS`, and the verification step only reads. An existing table with
 * a different engine, sort key, or column type is not silently adopted — the
 * command fails with the exact drift, because the table is derived and the fix
 * is to drop and rebuild it from the event stream, not to run with a layout the
 * mapper does not describe.
 *
 * The admin connection deliberately targets the server's `default` database: the
 * target database may not exist yet, and a client pinned to a missing database
 * fails every statement before the `CREATE DATABASE` can run.
 */

import { pathToFileURL } from "node:url";
import {
  createClickHouseConnection,
  createClickHouseExecutor,
  type ClickHouseExecutor,
} from "./client.js";
import { CLICKHOUSE_URL_VAR, loadClickHouseSettings } from "./settings.js";
import {
  CREATED_AT_COLUMN,
  DATABASE_EXISTS_SQL,
  DEFAULT_CLICKHOUSE_DATABASE,
  FEATURE_ROW_COLUMNS,
  FEATURE_SORT_KEY,
  FEATURE_TABLE,
  FEATURE_TABLE_ENGINE,
  INGEST_STATE_COLUMNS,
  INGEST_STATE_ENGINE,
  INGEST_STATE_SORT_KEY,
  INGEST_STATE_TABLE,
  TABLE_COLUMNS_SQL,
  TABLE_ENGINE_SQL,
  TABLE_EXISTS_SQL,
  assertDatabaseIdentifier,
  createDatabaseStatement,
  createFeatureTableStatement,
  createIngestStateStatement,
  featureTableParams,
  ingestStateParams,
  normalizeClickHouseType,
  parseSortingKey,
} from "./ddl.js";

/** The server database an admin operation connects to before the target exists. */
export const CLICKHOUSE_ADMIN_DATABASE = "default";

/** Outcome of one bootstrap run. */
export interface BootstrapResult {
  database: string;
  table: string;
  /** True when this run created the database (false when it already existed). */
  databaseCreated: boolean;
  /** True when this run created the table (false when it already existed). */
  tableCreated: boolean;
  engine: string;
  sortingKey: string[];
  /** Number of columns the verified table has. */
  columns: number;
  /** The ingest-state table created in the same database. */
  ingestStateTable: string;
  /** True when this run created the ingest-state table. */
  ingestStateCreated: boolean;
  /** Number of columns the verified ingest-state table has. */
  ingestStateColumns: number;
}

/** A schema that exists but does not match the layout the mapper writes. */
export class ClickHouseSchemaError extends Error {
  readonly issues: string[];

  constructor(database: string, issues: string[], table: string = FEATURE_TABLE) {
    super(
      `ClickHouse table ${database}.${table} does not match the expected schema:\n` +
        issues.map((issue) => `  - ${issue}`).join("\n") +
        `\nThe feature table is derived: drop it and re-run the bootstrap, then drain the ledger.`,
    );
    this.name = "ClickHouseSchemaError";
    this.issues = issues;
  }
}

interface CountRow {
  count: number | string;
}

interface EngineRow {
  engine: string;
  sorting_key: string;
}

interface ColumnRow {
  name: string;
  type: string;
}

function countOf(rows: readonly CountRow[]): number {
  return Number(rows[0]?.count ?? 0);
}

/**
 * Verify an existing table matches the expected engine, sort key, and column
 * types.
 *
 * Extra columns are tolerated (a later phase may add one); missing or retyped
 * columns are not, because the mapper and every read assume this layout.
 */
export function assertTableShape(
  database: string,
  table: string,
  engine: EngineRow | undefined,
  columns: readonly ColumnRow[],
  expectedEngine: string,
  expectedSortKey: readonly string[],
  expectedColumns: readonly { name: string; type: string }[],
): { engine: string; sortingKey: string[]; columns: number } {
  const issues: string[] = [];

  if (engine === undefined) {
    issues.push(`table ${table} is missing after CREATE TABLE`);
  } else {
    if (engine.engine !== expectedEngine) {
      issues.push(`engine is ${engine.engine}, expected ${expectedEngine}`);
    }
    const sortingKey = parseSortingKey(engine.sorting_key);
    if (sortingKey.join(",") !== expectedSortKey.join(",")) {
      issues.push(
        `ORDER BY is (${sortingKey.join(", ")}), expected (${expectedSortKey.join(", ")})`,
      );
    }
  }

  const actual = new Map(columns.map((column) => [column.name, column.type]));

  for (const column of expectedColumns) {
    const actualType = actual.get(column.name);
    if (actualType === undefined) {
      issues.push(`column ${column.name} is missing`);
      continue;
    }
    if (normalizeClickHouseType(actualType) !== normalizeClickHouseType(column.type)) {
      issues.push(
        `column ${column.name} is ${actualType}, expected ${column.type}`,
      );
    }
  }

  if (issues.length > 0) {
    throw new ClickHouseSchemaError(database, issues, table);
  }

  return {
    engine: engine?.engine ?? expectedEngine,
    sortingKey: engine === undefined ? [...expectedSortKey] : parseSortingKey(engine.sorting_key),
    columns: columns.length,
  };
}

/** Verify the feature table (see {@link assertTableShape}). */
export function assertFeatureTableShape(
  database: string,
  engine: EngineRow | undefined,
  columns: readonly ColumnRow[],
): { engine: string; sortingKey: string[]; columns: number } {
  return assertTableShape(
    database,
    FEATURE_TABLE,
    engine,
    columns,
    FEATURE_TABLE_ENGINE,
    FEATURE_SORT_KEY,
    [
      ...FEATURE_ROW_COLUMNS.map((column) => ({ name: column.name, type: column.type })),
      { name: CREATED_AT_COLUMN.name, type: CREATED_AT_COLUMN.type },
    ],
  );
}

/** Verify the ingest-state table (see {@link assertTableShape}). */
export function assertIngestStateShape(
  database: string,
  engine: EngineRow | undefined,
  columns: readonly ColumnRow[],
): { engine: string; sortingKey: string[]; columns: number } {
  return assertTableShape(
    database,
    INGEST_STATE_TABLE,
    engine,
    columns,
    INGEST_STATE_ENGINE,
    INGEST_STATE_SORT_KEY,
    INGEST_STATE_COLUMNS.map((column) => ({ name: column.name, type: column.type })),
  );
}

/**
 * Create the database and tables and verify the result.
 *
 * Idempotent: the statements are `IF NOT EXISTS`, and the booleans in the result
 * distinguish a first run from a repeat run without changing behavior. A second
 * run against the same server performs three no-op statements and two reads.
 */
export async function bootstrapClickHouse(
  executor: ClickHouseExecutor,
  database: string = DEFAULT_CLICKHOUSE_DATABASE,
): Promise<BootstrapResult> {
  assertDatabaseIdentifier(database);
  const params = featureTableParams(database);
  const ingestParams = ingestStateParams(database);

  const databaseExisted = countOf(await executor.query<CountRow>(DATABASE_EXISTS_SQL, params)) > 0;
  await executor.command(createDatabaseStatement(database));

  const tableExisted = countOf(await executor.query<CountRow>(TABLE_EXISTS_SQL, params)) > 0;
  await executor.command(createFeatureTableStatement(database));

  const ingestExisted = countOf(await executor.query<CountRow>(TABLE_EXISTS_SQL, ingestParams)) > 0;
  await executor.command(createIngestStateStatement(database));

  const [engine] = await executor.query<EngineRow>(TABLE_ENGINE_SQL, params);
  const columns = await executor.query<ColumnRow>(TABLE_COLUMNS_SQL, params);
  const verified = assertFeatureTableShape(database, engine, columns);

  const [ingestEngine] = await executor.query<EngineRow>(TABLE_ENGINE_SQL, ingestParams);
  const ingestColumns = await executor.query<ColumnRow>(TABLE_COLUMNS_SQL, ingestParams);
  const ingestVerified = assertIngestStateShape(database, ingestEngine, ingestColumns);

  return {
    database,
    table: FEATURE_TABLE,
    databaseCreated: !databaseExisted,
    tableCreated: !tableExisted,
    engine: verified.engine,
    sortingKey: verified.sortingKey,
    columns: verified.columns,
    ingestStateTable: INGEST_STATE_TABLE,
    ingestStateCreated: !ingestExisted,
    ingestStateColumns: ingestVerified.columns,
  };
}

/**
 * The operator/init entry point.
 *
 * Exit codes: 0 when the schema exists and matches (whether this run created it
 * or not), 1 on a connection, DDL, or schema-verification failure. Nothing is
 * ever dropped here.
 */
export async function main(): Promise<void> {
  const settings = loadClickHouseSettings();
  if (settings.url === undefined) {
    throw new Error(`${CLICKHOUSE_URL_VAR} is not set (expected e.g. http://127.0.0.1:8123)`);
  }

  const connection = createClickHouseConnection(
    { ...settings, database: CLICKHOUSE_ADMIN_DATABASE },
    { application: "spendlab-clickhouse-bootstrap", requestTimeoutMs: 30_000 },
  );

  try {
    const executor = createClickHouseExecutor(connection.get());
    const result = await bootstrapClickHouse(executor, settings.database);
    console.log(
      `[clickhouse] database ${result.database} ready (${result.databaseCreated ? "created" : "already existed"})`,
    );
    console.log(
      `[clickhouse] table ${result.database}.${result.table} ready (${result.tableCreated ? "created" : "already existed"}, ${result.columns} columns, engine ${result.engine}, ORDER BY (${result.sortingKey.join(", ")}))`,
    );
    console.log(
      `[clickhouse] table ${result.database}.${result.ingestStateTable} ready (${result.ingestStateCreated ? "created" : "already existed"}, ${result.ingestStateColumns} columns, engine ${INGEST_STATE_ENGINE}, ORDER BY (${INGEST_STATE_SORT_KEY.join(", ")}))`,
    );
    console.log("[clickhouse] bootstrap complete; re-running is a no-op");
  } finally {
    await connection.close();
  }
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[clickhouse] bootstrap failed: ${message}`);
    process.exitCode = 1;
  });
}
