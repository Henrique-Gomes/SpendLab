/**
 * ClickHouse bootstrap: first run, repeat run, retired-column migration, and
 * schema drift.
 *
 * The executor seam exists for exactly this test: a fake server keeps the
 * database/table state, so the idempotency and migration claims are exercised
 * without a running ClickHouse. The live path is verified separately with
 * `npm run clickhouse:bootstrap` against the Compose service.
 */

import { describe, expect, it } from "vitest";
import {
  bootstrapClickHouse,
  ClickHouseSchemaError,
} from "./bootstrap.js";
import type { ClickHouseExecutor } from "./client.js";
import {
  DATABASE_EXISTS_SQL,
  INGEST_STATE_COLUMNS,
  INGEST_STATE_TABLE,
  OUTCOME_COLUMNS,
  OUTCOME_INGEST_STATE_TABLE,
  OUTCOME_RECEIVED_AT_COLUMN,
  OUTCOME_TABLE,
  RETIRED_FEATURE_COLUMNS,
  TABLE_COLUMNS_SQL,
  TABLE_ENGINE_SQL,
  TABLE_EXISTS_SQL,
  featureTableColumns,
} from "./ddl.js";

interface FakeTable {
  engine: string;
  sortingKey: string;
  columns: { name: string; type: string }[];
}

interface FakeState {
  databases: Set<string>;
  tables: Map<string, FakeTable>;
  commands: string[];
}

interface FakeOptions {
  /** Start with the database already present. */
  database?: string;
  /** Start with this feature-table layout instead of the expected one. */
  table?: FakeTable;
}

function expectedTable(): FakeTable {
  return {
    engine: "ReplacingMergeTree",
    sortingKey: "feature_version, transaction_id",
    columns: featureTableColumns(),
  };
}

function expectedIngestState(): FakeTable {
  return {
    engine: "ReplacingMergeTree",
    sortingKey: "id",
    columns: INGEST_STATE_COLUMNS.map((column) => ({ name: column.name, type: column.type })),
  };
}

function expectedOutcome(): FakeTable {
  return {
    engine: "ReplacingMergeTree",
    sortingKey: "transaction_id, outcome_id",
    columns: [
      ...OUTCOME_COLUMNS.map((column) => ({ name: column.name, type: column.type })),
      { name: OUTCOME_RECEIVED_AT_COLUMN.name, type: OUTCOME_RECEIVED_AT_COLUMN.type },
    ],
  };
}

/** The table a fresh `CREATE` materializes for each known name. */
function freshTable(table: string): FakeTable {
  if (table === INGEST_STATE_TABLE) return expectedIngestState();
  if (table === OUTCOME_TABLE) return expectedOutcome();
  if (table === OUTCOME_INGEST_STATE_TABLE) return expectedIngestState();
  return expectedTable();
}

function fakeState(options: FakeOptions = {}): FakeState {
  const state: FakeState = {
    databases: new Set(options.database === undefined ? [] : [options.database]),
    tables: new Map(),
    commands: [],
  };
  if (options.table !== undefined && options.database !== undefined) {
    state.tables.set(`${options.database}.policy_feature_rows`, options.table);
  }
  return state;
}

/** Minimal server: materializes the expected schema when it sees CREATE. */
function fakeExecutor(state: FakeState): ClickHouseExecutor {
  return {
    async command(statement: string): Promise<void> {
      state.commands.push(statement);
      const database = /^CREATE DATABASE IF NOT EXISTS (\w+)$/.exec(statement);
      if (database?.[1] !== undefined) {
        state.databases.add(database[1]);
        return;
      }
      const table = /^CREATE TABLE IF NOT EXISTS (\w+)\.(\w+)/.exec(statement);
      if (table?.[1] !== undefined && table[2] !== undefined) {
        const key = `${table[1]}.${table[2]}`;
        if (!state.tables.has(key)) {
          state.tables.set(key, freshTable(table[2]));
        }
        return;
      }
      const alter = /^ALTER TABLE (\w+)\.(\w+) DROP COLUMN IF EXISTS (\w+)$/.exec(statement);
      if (alter?.[1] !== undefined && alter[2] !== undefined && alter[3] !== undefined) {
        const existing = state.tables.get(`${alter[1]}.${alter[2]}`);
        if (existing !== undefined) {
          existing.columns = existing.columns.filter((column) => column.name !== alter[3]);
        }
        return;
      }
      throw new Error(`unexpected command: ${statement}`);
    },

    async query<Row>(statement: string, params?: Record<string, unknown>): Promise<Row[]> {
      const database = String(params?.database ?? "");
      const tableName = String(params?.table ?? "policy_feature_rows");
      const table = state.tables.get(`${database}.${tableName}`);

      if (statement === DATABASE_EXISTS_SQL) {
        return [{ count: state.databases.has(database) ? 1 : 0 }] as Row[];
      }
      if (statement === TABLE_EXISTS_SQL) {
        return [{ count: table === undefined ? 0 : 1 }] as Row[];
      }
      if (statement === TABLE_ENGINE_SQL) {
        return table === undefined
          ? []
          : ([{ engine: table.engine, sorting_key: table.sortingKey }] as Row[]);
      }
      if (statement === TABLE_COLUMNS_SQL) {
        return (table?.columns ?? []) as Row[];
      }
      throw new Error(`unexpected query: ${statement}`);
    },
  };
}

describe("bootstrapClickHouse", () => {
  it("creates the database and all four tables on an empty server", async () => {
    const state = fakeState();

    const result = await bootstrapClickHouse(fakeExecutor(state), "spendlab");

    expect(result).toEqual({
      database: "spendlab",
      table: "policy_feature_rows",
      databaseCreated: true,
      tableCreated: true,
      engine: "ReplacingMergeTree",
      sortingKey: ["feature_version", "transaction_id"],
      columns: 35,
      ingestStateTable: "ingest_state",
      ingestStateCreated: true,
      ingestStateColumns: 5,
      outcomeTable: "transaction_outcomes",
      outcomeTableCreated: true,
      engineOutcome: "ReplacingMergeTree",
      outcomeSortingKey: ["transaction_id", "outcome_id"],
      outcomeColumns: 8,
      outcomeIngestStateTable: "outcome_ingest_state",
      outcomeIngestStateCreated: true,
      outcomeIngestStateColumns: 5,
      migratedColumns: [],
    });
    expect(state.commands).toHaveLength(5);
    expect(state.commands[0]).toContain("CREATE DATABASE IF NOT EXISTS spendlab");
    expect(state.commands[1]).toContain("CREATE TABLE IF NOT EXISTS spendlab.policy_feature_rows");
    expect(state.commands[2]).toContain("CREATE TABLE IF NOT EXISTS spendlab.ingest_state");
    expect(state.commands[3]).toContain("CREATE TABLE IF NOT EXISTS spendlab.transaction_outcomes");
    expect(state.commands[4]).toContain(
      "CREATE TABLE IF NOT EXISTS spendlab.outcome_ingest_state",
    );
  });

  it("is harmless when run twice: the second run creates nothing and still verifies", async () => {
    const state = fakeState();
    const executor = fakeExecutor(state);

    const first = await bootstrapClickHouse(executor, "spendlab");
    const second = await bootstrapClickHouse(executor, "spendlab");

    expect(first.databaseCreated).toBe(true);
    expect(first.tableCreated).toBe(true);
    expect(second).toEqual({
      ...first,
      databaseCreated: false,
      tableCreated: false,
      ingestStateCreated: false,
      outcomeTableCreated: false,
      outcomeIngestStateCreated: false,
    });
    // Both runs issue the same five idempotent statements; the tables are unchanged.
    expect(state.commands).toHaveLength(10);
    expect(state.tables.get("spendlab.policy_feature_rows")?.columns).toEqual(
      featureTableColumns(),
    );
    expect(state.tables.get("spendlab.ingest_state")?.columns).toEqual(
      expectedIngestState().columns,
    );
    expect(state.tables.get("spendlab.transaction_outcomes")?.columns).toEqual(
      expectedOutcome().columns,
    );
  });

  it("migrates an existing feature table by dropping the retired label columns", async () => {
    // The layout written before phase 2: four outcome-label columns are present.
    const legacyColumns = [
      ...featureTableColumns(),
      ...RETIRED_FEATURE_COLUMNS.map((name) => ({ name, type: "LowCardinality(String)" })),
    ];
    const state = fakeState({
      database: "spendlab",
      table: { ...expectedTable(), columns: legacyColumns },
    });

    const result = await bootstrapClickHouse(fakeExecutor(state), "spendlab");

    expect(result.migratedColumns).toEqual([...RETIRED_FEATURE_COLUMNS]);
    expect(result.tableCreated).toBe(false);
    // Four ALTERs plus the four idempotent CREATEs.
    expect(state.commands.filter((command) => command.startsWith("ALTER TABLE"))).toEqual([
      "ALTER TABLE spendlab.policy_feature_rows DROP COLUMN IF EXISTS risk_outcome",
      "ALTER TABLE spendlab.policy_feature_rows DROP COLUMN IF EXISTS risk_type",
      "ALTER TABLE spendlab.policy_feature_rows DROP COLUMN IF EXISTS outcome_source",
      "ALTER TABLE spendlab.policy_feature_rows DROP COLUMN IF EXISTS label_matured_at",
    ]);
    expect(state.tables.get("spendlab.policy_feature_rows")?.columns).toEqual(
      featureTableColumns(),
    );
  });

  it("fails loudly when the existing table uses the wrong engine", async () => {
    const state = fakeState({
      database: "spendlab",
      table: { ...expectedTable(), engine: "MergeTree" },
    });

    const error = await bootstrapClickHouse(fakeExecutor(state), "spendlab").catch(
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(ClickHouseSchemaError);
    expect((error as Error).message).toContain(
      "engine is MergeTree, expected ReplacingMergeTree",
    );
  });

  it("fails loudly when the existing table has the wrong sort key", async () => {
    const state = fakeState({
      database: "spendlab",
      table: { ...expectedTable(), sortingKey: "transaction_id" },
    });

    await expect(bootstrapClickHouse(fakeExecutor(state), "spendlab")).rejects.toThrow(
      /ORDER BY is \(transaction_id\), expected \(feature_version, transaction_id\)/,
    );
  });

  it("fails loudly when a column is missing or has a different type", async () => {
    // Retype occurred_at and drop is_story from the same table.
    const columns = expectedTable()
      .columns.filter((column) => column.name !== "is_story")
      .map((column) =>
        column.name === "occurred_at" ? { ...column, type: "DateTime" } : column,
      );
    const state = fakeState({
      database: "spendlab",
      table: { ...expectedTable(), columns },
    });

    const error = await bootstrapClickHouse(fakeExecutor(state), "spendlab").catch(
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(ClickHouseSchemaError);
    expect((error as ClickHouseSchemaError).issues).toEqual(
      expect.arrayContaining([
        "column occurred_at is DateTime, expected DateTime64(3, 'UTC')",
        "column is_story is missing",
      ]),
    );
  });

  it("fails loudly when the outcome replica has drifted", async () => {
    const state = fakeState();
    const executor = fakeExecutor(state);
    await bootstrapClickHouse(executor, "spendlab");
    const outcome = state.tables.get("spendlab.transaction_outcomes")!;
    outcome.sortingKey = "outcome_id";

    await expect(bootstrapClickHouse(executor, "spendlab")).rejects.toThrow(
      /transaction_outcomes does not match the expected schema/,
    );
  });

  it("rejects an invalid database name before issuing any DDL", async () => {
    const state = fakeState();

    await expect(bootstrapClickHouse(fakeExecutor(state), "bad;name")).rejects.toThrow(
      /invalid ClickHouse database name/,
    );
    expect(state.commands).toHaveLength(0);
  });
});
