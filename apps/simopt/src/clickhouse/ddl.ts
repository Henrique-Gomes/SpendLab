/**
 * ClickHouse schema of the derived analytics store.
 *
 * `adopt-clickhouse-analytics` moved the `PolicyFeatureRow` store from
 * `db-analytics` Postgres to ClickHouse; `transaction-outcomes` phase 2 adds the
 * outcome replica and removes the outcome-label columns from the feature rows.
 * This module is the single definition of every target table: the bootstrap
 * command executes it, and the typed mapper (`./mapper.ts`) is checked against
 * the same column lists so the DDL and the row shapes cannot drift.
 *
 * Layout (design: "Postgres source of truth, ClickHouse replica"):
 *
 * - `policy_feature_rows` — one row per delivered transaction:
 *   - `ReplacingMergeTree`, ordered by `(feature_version, transaction_id)` — the
 *     logical row identity, so a redelivered batch collapses;
 *   - feature inputs and the report-only risk-engine fields only. The outcome
 *     labels (`risk_outcome`, `risk_type`, `outcome_source`,
 *     `label_matured_at`) were removed by `transaction-outcomes` phase 2 and are
 *     derived at read time from `transaction_outcomes` in phase 3;
 * - `transaction_outcomes` — the append-only replica of the ledger's
 *   `transaction_outcomes` source table:
 *   - `ReplacingMergeTree(received_at)`, ordered by
 *     `(transaction_id, outcome_id)`: the outcome id is the logical identity, so
 *     a duplicate `OutcomeObserved` delivery collapses to one row and `FINAL`
 *     reads the newest append;
 *   - the observation columns (`source`, `outcome`, `risk_type`, `observed_at`,
 *     optional `amount_cents`) plus the store-managed `received_at` the mapper
 *     never sets;
 * - `ingest_state` and `outcome_ingest_state` — independent watermarks for the
 *   transaction and outcome consumers, one singleton row each.
 *
 * Every timestamp is `DateTime64(3, 'UTC')` (millisecond precision); money is
 * integer cents (`Int64`); label-like strings are `LowCardinality(String)`.
 *
 * Every table is **derived and rebuildable**: the feature rows are a projection
 * of the ledger's `TransactionCreated` stream and the outcomes of its
 * `OutcomeObserved` stream and `transaction_outcomes` source table. There is no
 * snapshot, dataset version, or backup artifact — an empty table plus a
 * re-drain/reconcile rebuilds the same rows.
 */

/** Default ClickHouse database (`CLICKHOUSE_DATABASE`). */
export const DEFAULT_CLICKHOUSE_DATABASE = "spendlab";

/** The feature table. It holds `PolicyFeatureRow` only. */
export const FEATURE_TABLE = "policy_feature_rows";

/** The append-only replica of the ledger's `transaction_outcomes`. */
export const OUTCOME_TABLE = "transaction_outcomes";

/**
 * The outcome columns the mapper writes, in DDL order.
 *
 * They mirror the ledger's authoritative `transaction_outcomes` row (the
 * `OutcomeObserved` v1 payload): the outcome id is the logical identity, the
 * transaction id the join key back to a feature row, and the observation carries
 * the provenance, the classification, the risk type, the observed time, and an
 * optional observed amount. `created_at` is deliberately absent: it is ledger
 * bookkeeping, not part of the observation.
 */
export const OUTCOME_COLUMNS = [
  { name: "outcome_id", type: "String" },
  { name: "transaction_id", type: "String" },
  { name: "source", type: "LowCardinality(String)" },
  { name: "outcome", type: "LowCardinality(String)" },
  { name: "risk_type", type: "LowCardinality(String)" },
  { name: "observed_at", type: "DateTime64(3, 'UTC')" },
  { name: "amount_cents", type: "Nullable(Int64)" },
] as const satisfies readonly FeatureColumn[];

/** The store-managed replica write time; the mapper never sets it. */
export const OUTCOME_RECEIVED_AT_COLUMN = {
  name: "received_at",
  type: "DateTime64(3, 'UTC')",
  defaultExpression: "now64(3)",
} as const;

/**
 * The physical row identity of the replica, in sort-key order.
 *
 * `(transaction_id, outcome_id)` makes the read path's join (by transaction)
 * efficient and keeps one logical row per outcome id, which is what makes a
 * duplicate delivery collapse under `FINAL`.
 */
export const OUTCOME_SORT_KEY = ["transaction_id", "outcome_id"] as const;

/** The replica engine. */
export const OUTCOME_TABLE_ENGINE = "ReplacingMergeTree";

/** The column that decides which replica write wins under `FINAL`. */
export const OUTCOME_VERSION_COLUMN = "received_at";

/**
 * Feature-row columns retired by `transaction-outcomes` phase 2.
 *
 * `policy_feature_rows` is derived, so the bootstrap drops these from an
 * existing table instead of asking an operator to rebuild the analytics store:
 * the rows carry no value the source tables cannot reproduce.
 */
export const RETIRED_FEATURE_COLUMNS = [
  "risk_outcome",
  "risk_type",
  "outcome_source",
  "label_matured_at",
] as const;

/**
 * The ingest-state table (phase 2, task 2.3).
 *
 * It holds the one thing ClickHouse cannot derive from the feature rows: the
 * consumer's watermark (newest processed event publication time and its event
 * id) and the applied-event counter. One row, `id = 'current'`, versioned by
 * `updated_at` so `FINAL` always reads the newest write.
 *
 * Keeping it in the analytics store is what makes health, the data summary, and
 * the reset ClickHouse-only: there is no `db-analytics` read anywhere after
 * phase 2.
 */
export const INGEST_STATE_TABLE = "ingest_state";

/** The physical row identity of `ingest_state`. */
export const INGEST_STATE_SORT_KEY = ["id"] as const;

/** The ingest-state engine and its replacing version column. */
export const INGEST_STATE_ENGINE = "ReplacingMergeTree";

/** The column that decides which ingest-state write wins under `FINAL`. */
export const INGEST_STATE_VERSION_COLUMN = "updated_at";

/** The singleton row id of the ingest watermark. */
export const INGEST_STATE_ROW_ID = "current";

/** Every column of `ingest_state`, in DDL order. */
export const INGEST_STATE_COLUMNS = [
  { name: "id", type: "LowCardinality(String)" },
  { name: "last_processed_event_at", type: "DateTime64(3, 'UTC')" },
  { name: "processed_event_count", type: "UInt64" },
  { name: "last_event_id", type: "String" },
  { name: "updated_at", type: "DateTime64(3, 'UTC')" },
] as const satisfies readonly FeatureColumn[];

/**
 * The independent outcome-ingest state (`transaction-outcomes` phase 2).
 *
 * The outcome consumer advances its own watermark, applied-event counter, and
 * last event id, so a stalled or lost outcome event is visible without moving
 * the transaction watermark (and vice versa). Same singleton shape as
 * `ingest_state`: one row, `id = 'current'`, `ReplacingMergeTree(updated_at)`.
 */
export const OUTCOME_INGEST_STATE_TABLE = "outcome_ingest_state";

/** The outcome state reuses the transaction state's shape exactly. */
export const OUTCOME_INGEST_STATE_COLUMNS = INGEST_STATE_COLUMNS;

/** The outcome ingest-state engine and its replacing version column. */
export const OUTCOME_INGEST_STATE_ENGINE = INGEST_STATE_ENGINE;

/** The outcome ingest-state sort key. */
export const OUTCOME_INGEST_STATE_SORT_KEY = INGEST_STATE_SORT_KEY;

/** The physical row identity of the outcome watermark. */
export const OUTCOME_INGEST_STATE_ROW_ID = INGEST_STATE_ROW_ID;

/** A ClickHouse column: name plus its DDL type. */
export interface FeatureColumn {
  readonly name: string;
  readonly type: string;
}

/**
 * The columns the mapper writes, in DDL order.
 *
 * The order is the `PolicyFeatureRow` shape: identity and occurrence time,
 * amount, employee/department attributes, merchant attributes, time features,
 * spend aggregates, velocity/duplicate counts, behavior features, the story
 * flag, and the report-only risk-engine fields. `mapper.test.ts` asserts the
 * mapped row has exactly these keys.
 *
 * The outcome label fields (`risk_outcome`, `risk_type`, `outcome_source`,
 * `label_matured_at`) are **not** here: `transaction-outcomes` made labels a
 * read-time view over `transaction_outcomes`, so a feature row is feature-only.
 */
export const FEATURE_ROW_COLUMNS = [
  // Identity, feature version, and occurrence time.
  { name: "transaction_id", type: "String" },
  { name: "feature_version", type: "String" },
  { name: "occurred_at", type: "DateTime64(3, 'UTC')" },

  // Transaction amount.
  { name: "amount_cents", type: "Int64" },
  { name: "currency", type: "LowCardinality(String)" },

  // Employee and department attributes, denormalized from the event payload.
  { name: "employee_id", type: "String" },
  { name: "employee_name", type: "String" },
  { name: "department_id", type: "LowCardinality(String)" },
  { name: "department_name", type: "LowCardinality(String)" },
  { name: "seniority", type: "LowCardinality(String)" },
  { name: "employee_country", type: "LowCardinality(String)" },

  // Merchant attributes, denormalized from the event payload.
  { name: "merchant_id", type: "String" },
  { name: "merchant_name", type: "String" },
  { name: "merchant_category", type: "LowCardinality(String)" },
  { name: "merchant_country", type: "LowCardinality(String)" },
  { name: "approved_vendor", type: "Bool" },

  // Time features, derived from `occurredAt` in UTC.
  { name: "hour_of_day", type: "UInt8" },
  { name: "day_of_week", type: "UInt8" },
  { name: "is_weekend", type: "Bool" },

  // Spend aggregates. Each includes the current transaction's amount.
  { name: "employee_daily_spend_cents", type: "Int64" },
  { name: "employee_monthly_spend_cents", type: "Int64" },
  { name: "department_monthly_spend_cents", type: "Int64" },
  { name: "employee_category_monthly_spend_cents", type: "Int64" },

  // Velocity and duplicate counts: prior rows only, current row excluded.
  { name: "employee_txn_count_24h", type: "UInt32" },
  { name: "employee_txn_count_7d", type: "UInt32" },
  { name: "employee_merchant_txn_count_30d", type: "UInt32" },
  { name: "duplicate_count_48h", type: "UInt32" },

  // Behavior features.
  { name: "amount_zscore", type: "Float64" },
  { name: "is_new_merchant", type: "Bool" },
  { name: "country_mismatch", type: "Bool" },
  { name: "is_story", type: "Bool" },

  // Report-only decision-time risk-engine score.
  { name: "risk_score", type: "Nullable(Int32)" },
  { name: "risk_engine_version", type: "Nullable(String)" },
  { name: "risk_score_as_of", type: "Nullable(DateTime64(3, 'UTC'))" },
] as const satisfies readonly FeatureColumn[];

/** The store-managed write time; the mapper never sets it. */
export const CREATED_AT_COLUMN = {
  name: "created_at",
  type: "DateTime64(3, 'UTC')",
  defaultExpression: "now64(3)",
} as const;

/** The physical row identity, in sort-key order. */
export const FEATURE_SORT_KEY = ["feature_version", "transaction_id"] as const;

/** The table engine the change specifies. */
export const FEATURE_TABLE_ENGINE = "ReplacingMergeTree";

/** Every column of the feature table, in order (write columns plus `created_at`). */
export function featureTableColumns(): FeatureColumn[] {
  return [
    ...FEATURE_ROW_COLUMNS.map((column) => ({ name: column.name, type: column.type })),
    { name: CREATED_AT_COLUMN.name, type: CREATED_AT_COLUMN.type },
  ];
}

/** Every column of the outcome replica, in order (write columns plus `received_at`). */
export function outcomeTableColumns(): FeatureColumn[] {
  return [
    ...OUTCOME_COLUMNS.map((column) => ({ name: column.name, type: column.type })),
    { name: OUTCOME_RECEIVED_AT_COLUMN.name, type: OUTCOME_RECEIVED_AT_COLUMN.type },
  ];
}

/**
 * Validate a database identifier read from the environment.
 *
 * The name is interpolated into DDL, so it is restricted to the unquoted
 * ClickHouse identifier grammar instead of being escaped ad hoc. Rejecting is
 * better than quoting: a database the operator did not intend is a
 * configuration error, not something to silently create.
 */
export function assertDatabaseIdentifier(value: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    throw new Error(
      `invalid ClickHouse database name "${value}": expected [A-Za-z_][A-Za-z0-9_]*`,
    );
  }
  return value;
}

/** `database.table`, validated. */
export function qualifiedFeatureTable(database: string): string {
  return `${assertDatabaseIdentifier(database)}.${FEATURE_TABLE}`;
}

/** `database.table` for the ingest state, validated. */
export function qualifiedIngestStateTable(database: string): string {
  return `${assertDatabaseIdentifier(database)}.${INGEST_STATE_TABLE}`;
}

/** `database.table` for the outcome replica, validated. */
export function qualifiedOutcomeTable(database: string): string {
  return `${assertDatabaseIdentifier(database)}.${OUTCOME_TABLE}`;
}

/** `database.table` for the outcome ingest state, validated. */
export function qualifiedOutcomeIngestStateTable(database: string): string {
  return `${assertDatabaseIdentifier(database)}.${OUTCOME_INGEST_STATE_TABLE}`;
}

/** `CREATE DATABASE IF NOT EXISTS …` — idempotent by construction. */
export function createDatabaseStatement(database: string): string {
  return `CREATE DATABASE IF NOT EXISTS ${assertDatabaseIdentifier(database)}`;
}

/**
 * The `CREATE TABLE IF NOT EXISTS` body shared by the two singleton state
 * tables. `ReplacingMergeTree(updated_at)` keeps one logical row per `id`: every
 * batch appends the new watermark, and `FINAL` reads only the newest one.
 */
function createStateTableStatement(
  database: string,
  table: string,
  columns: readonly FeatureColumn[],
  engine: string,
  versionColumn: string,
  sortKey: readonly string[],
): string {
  const body = columns.map((column) => `    ${column.name} ${column.type}`).join(",\n");
  return [
    `CREATE TABLE IF NOT EXISTS ${assertDatabaseIdentifier(database)}.${table}`,
    "(",
    body,
    ")",
    `ENGINE = ${engine}(${versionColumn})`,
    `ORDER BY (${sortKey.join(", ")})`,
  ].join("\n");
}

/** `CREATE TABLE IF NOT EXISTS …` for the transaction ingest-state table. */
export function createIngestStateStatement(database: string): string {
  return createStateTableStatement(
    database,
    INGEST_STATE_TABLE,
    INGEST_STATE_COLUMNS,
    INGEST_STATE_ENGINE,
    INGEST_STATE_VERSION_COLUMN,
    INGEST_STATE_SORT_KEY,
  );
}

/** `CREATE TABLE IF NOT EXISTS …` for the independent outcome ingest state. */
export function createOutcomeIngestStateStatement(database: string): string {
  return createStateTableStatement(
    database,
    OUTCOME_INGEST_STATE_TABLE,
    OUTCOME_INGEST_STATE_COLUMNS,
    OUTCOME_INGEST_STATE_ENGINE,
    INGEST_STATE_VERSION_COLUMN,
    OUTCOME_INGEST_STATE_SORT_KEY,
  );
}

/**
 * `CREATE TABLE IF NOT EXISTS …` for the append-only outcome replica.
 *
 * `ReplacingMergeTree(received_at)` keeps one logical row per
 * `(transaction_id, outcome_id)`. Outcomes are immutable, so a duplicate
 * delivery rewrites the same values; the `received_at` version only decides which
 * physical copy `FINAL` keeps.
 */
export function createOutcomeTableStatement(database: string): string {
  const columns = outcomeTableColumns()
    .map((column) => {
      if (column.name === OUTCOME_RECEIVED_AT_COLUMN.name) {
        return `    ${column.name} ${column.type} DEFAULT ${OUTCOME_RECEIVED_AT_COLUMN.defaultExpression}`;
      }
      return `    ${column.name} ${column.type}`;
    })
    .join(",\n");

  return [
    `CREATE TABLE IF NOT EXISTS ${qualifiedOutcomeTable(database)}`,
    "(",
    columns,
    ")",
    `ENGINE = ${OUTCOME_TABLE_ENGINE}(${OUTCOME_VERSION_COLUMN})`,
    `ORDER BY (${OUTCOME_SORT_KEY.join(", ")})`,
  ].join("\n");
}

/**
 * `ALTER TABLE … DROP COLUMN IF EXISTS` for every retired feature column that is
 * still present.
 *
 * This is the change's ClickHouse migration: the feature table is derived, so
 * dropping a column the mapper no longer writes is safe and needs no rebuild.
 * The bootstrap calls it with the columns the live table actually has, which
 * makes a repeat run a no-op and an old table converge to the new layout.
 */
export function dropRetiredFeatureColumnsStatements(
  database: string,
  presentColumns: readonly string[],
): string[] {
  const present = new Set(presentColumns);
  return RETIRED_FEATURE_COLUMNS.filter((column) => present.has(column)).map(
    (column) =>
      `ALTER TABLE ${qualifiedFeatureTable(database)} DROP COLUMN IF EXISTS ${column}`,
  );
}

/**
 * `CREATE TABLE IF NOT EXISTS …` for the feature table.
 *
 * Idempotent by construction: a second bootstrap against the same database
 * executes the same statement and changes nothing. An *incompatible* existing
 * table is not silently accepted — `bootstrapClickHouse` verifies engine, sort
 * key, and column types afterwards and fails loudly instead.
 */
export function createFeatureTableStatement(database: string): string {
  const columns = featureTableColumns()
    .map((column) => {
      if (column.name === CREATED_AT_COLUMN.name) {
        return `    ${column.name} ${column.type} DEFAULT ${CREATED_AT_COLUMN.defaultExpression}`;
      }
      return `    ${column.name} ${column.type}`;
    })
    .join(",\n");

  return [
    `CREATE TABLE IF NOT EXISTS ${qualifiedFeatureTable(database)}`,
    "(",
    columns,
    ")",
    `ENGINE = ${FEATURE_TABLE_ENGINE}`,
    `ORDER BY (${FEATURE_SORT_KEY.join(", ")})`,
  ].join("\n");
}

/** `1` when the database exists, `0` otherwise. */
export const DATABASE_EXISTS_SQL =
  "SELECT count() AS count FROM system.databases WHERE name = {database:String}";

/** `1` when the feature table exists in the database, `0` otherwise. */
export const TABLE_EXISTS_SQL = `
SELECT count() AS count
  FROM system.tables
 WHERE database = {database:String}
   AND name = {table:String}
`;

/** Engine and sort key of an existing feature table. */
export const TABLE_ENGINE_SQL = `
SELECT engine,
       sorting_key
  FROM system.tables
 WHERE database = {database:String}
   AND name = {table:String}
`;

/** Name and type of every column of an existing feature table, in position. */
export const TABLE_COLUMNS_SQL = `
SELECT name,
       type
  FROM system.columns
 WHERE database = {database:String}
   AND table = {table:String}
 ORDER BY position
`;

/** Parameters shared by the schema-inspection statements. */
export function featureTableParams(database: string): { database: string; table: string } {
  assertDatabaseIdentifier(database);
  return { database, table: FEATURE_TABLE };
}

/** Parameters of the ingest-state inspection statements. */
export function ingestStateParams(database: string): { database: string; table: string } {
  assertDatabaseIdentifier(database);
  return { database, table: INGEST_STATE_TABLE };
}

/** Parameters of the outcome-replica inspection statements. */
export function outcomeTableParams(database: string): { database: string; table: string } {
  assertDatabaseIdentifier(database);
  return { database, table: OUTCOME_TABLE };
}

/** Parameters of the outcome ingest-state inspection statements. */
export function outcomeIngestStateParams(database: string): { database: string; table: string } {
  assertDatabaseIdentifier(database);
  return { database, table: OUTCOME_INGEST_STATE_TABLE };
}

/**
 * Normalize a ClickHouse type string for comparison.
 *
 * `system.columns.type` renders the DDL type; spaces vary between versions
 * (`DateTime64(3, 'UTC')` vs `DateTime64(3,'UTC')`), so comparison ignores
 * whitespace. Everything else (quoting, case, wrappers) must match: a type
 * change is exactly the drift this check exists to catch.
 */
export function normalizeClickHouseType(type: string): string {
  return type.replace(/\s+/g, "");
}

/** Normalize a `system.tables.sorting_key` value into column names. */
export function parseSortingKey(sortingKey: string): string[] {
  return sortingKey
    .replace(/[()]/g, "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}
