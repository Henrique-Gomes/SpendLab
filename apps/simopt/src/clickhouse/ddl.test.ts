/**
 * ClickHouse DDL contract.
 *
 * The layout is specified by `adopt-clickhouse-analytics` and extended by
 * `transaction-outcomes` phase 2: a feature table keyed by
 * `(feature_version, transaction_id)` with no outcome labels, an append-only
 * outcome replica keyed by `(transaction_id, outcome_id)`, and two independent
 * singleton ingest-state tables. These tests pin the generated DDL so a refactor
 * cannot silently change the store, and pin the column lists the mappers are
 * checked against.
 */

import { describe, expect, it } from "vitest";
import {
  CREATED_AT_COLUMN,
  DATABASE_EXISTS_SQL,
  FEATURE_ROW_COLUMNS,
  FEATURE_SORT_KEY,
  FEATURE_TABLE,
  FEATURE_TABLE_ENGINE,
  INGEST_STATE_COLUMNS,
  INGEST_STATE_ROW_ID,
  INGEST_STATE_SORT_KEY,
  INGEST_STATE_TABLE,
  OUTCOME_COLUMNS,
  OUTCOME_INGEST_STATE_COLUMNS,
  OUTCOME_INGEST_STATE_ROW_ID,
  OUTCOME_INGEST_STATE_SORT_KEY,
  OUTCOME_INGEST_STATE_TABLE,
  OUTCOME_RECEIVED_AT_COLUMN,
  OUTCOME_SORT_KEY,
  OUTCOME_TABLE,
  OUTCOME_TABLE_ENGINE,
  RETIRED_FEATURE_COLUMNS,
  assertDatabaseIdentifier,
  createDatabaseStatement,
  createFeatureTableStatement,
  createIngestStateStatement,
  createOutcomeIngestStateStatement,
  createOutcomeTableStatement,
  dropRetiredFeatureColumnsStatements,
  featureTableColumns,
  featureTableParams,
  ingestStateParams,
  normalizeClickHouseType,
  outcomeIngestStateParams,
  outcomeTableColumns,
  outcomeTableParams,
  parseSortingKey,
  qualifiedFeatureTable,
  qualifiedIngestStateTable,
  qualifiedOutcomeIngestStateTable,
  qualifiedOutcomeTable,
} from "./ddl.js";
import { toClickHouseFeatureRow, toClickHouseOutcomeRow } from "./mapper.js";
import { makeFeatureRow } from "../test-fixtures.js";

describe("ClickHouse feature table DDL", () => {
  it("describes the specified engine, order key, and table", () => {
    const ddl = createFeatureTableStatement("spendlab");

    expect(ddl).toContain("CREATE TABLE IF NOT EXISTS spendlab.policy_feature_rows");
    expect(ddl).toContain(`ENGINE = ${FEATURE_TABLE_ENGINE}`);
    expect(ddl).toContain(`ORDER BY (${FEATURE_SORT_KEY.join(", ")})`);
    expect(FEATURE_TABLE).toBe("policy_feature_rows");
    expect(FEATURE_SORT_KEY).toEqual(["feature_version", "transaction_id"]);
  });

  it("uses DateTime64(3, 'UTC') for every timestamp", () => {
    const ddl = createFeatureTableStatement("spendlab");

    for (const name of ["occurred_at", "risk_score_as_of", "created_at"]) {
      expect(ddl).toMatch(
        new RegExp(`${name} (Nullable\\()?DateTime64\\(3, 'UTC'\\)`),
      );
    }
  });

  it("uses integer cents, booleans, counts, and a float z-score", () => {
    const ddl = createFeatureTableStatement("spendlab");

    expect(ddl).toContain("amount_cents Int64");
    expect(ddl).toContain("employee_daily_spend_cents Int64");
    expect(ddl).toContain("employee_monthly_spend_cents Int64");
    expect(ddl).toContain("department_monthly_spend_cents Int64");
    expect(ddl).toContain("employee_category_monthly_spend_cents Int64");
    expect(ddl).toContain("approved_vendor Bool");
    expect(ddl).toContain("is_weekend Bool");
    expect(ddl).toContain("employee_txn_count_24h UInt32");
    expect(ddl).toContain("duplicate_count_48h UInt32");
    expect(ddl).toContain("amount_zscore Float64");
  });

  it("stores label strings as LowCardinality(String)", () => {
    const ddl = createFeatureTableStatement("spendlab");

    for (const name of [
      "currency",
      "department_id",
      "department_name",
      "seniority",
      "employee_country",
      "merchant_category",
      "merchant_country",
    ]) {
      expect(ddl).toContain(`${name} LowCardinality(String)`);
    }
  });

  it("carries no outcome-label columns", () => {
    const ddl = createFeatureTableStatement("spendlab");

    for (const name of RETIRED_FEATURE_COLUMNS) {
      expect(ddl).not.toContain(`${name} `);
    }
  });

  it("adds the store-managed created_at with a default", () => {
    const ddl = createFeatureTableStatement("spendlab");

    expect(ddl).toContain(
      `${CREATED_AT_COLUMN.name} ${CREATED_AT_COLUMN.type} DEFAULT ${CREATED_AT_COLUMN.defaultExpression}`,
    );
  });

  it("creates the database idempotently", () => {
    expect(createDatabaseStatement("spendlab")).toBe(
      "CREATE DATABASE IF NOT EXISTS spendlab",
    );
  });

  it("rejects a database name that is not a bare identifier", () => {
    for (const value of ["", "spend lab", "spendlab;DROP TABLE x", "1spendlab", "spend-lab"]) {
      expect(() => assertDatabaseIdentifier(value)).toThrow(/invalid ClickHouse database name/);
    }
    expect(assertDatabaseIdentifier("spendlab_analytics_2")).toBe("spendlab_analytics_2");
  });

  it("qualifies the table with the validated database", () => {
    expect(qualifiedFeatureTable("spendlab")).toBe("spendlab.policy_feature_rows");
    expect(() => qualifiedFeatureTable("bad name")).toThrow(/invalid ClickHouse database name/);
  });

  it("binds typed query parameters to the schema inspection statements", () => {
    expect(featureTableParams("spendlab")).toEqual({
      database: "spendlab",
      table: "policy_feature_rows",
    });
    expect(DATABASE_EXISTS_SQL).toContain("{database:String}");
  });
});

describe("feature column list", () => {
  it("covers every PolicyFeatureRow input exactly once, plus created_at", () => {
    const mapped = Object.keys(toClickHouseFeatureRow(makeFeatureRow()));
    const columns = FEATURE_ROW_COLUMNS.map((column) => column.name);

    expect(mapped).toEqual(columns);
    expect(new Set(mapped).size).toBe(mapped.length);
    expect(featureTableColumns().map((column) => column.name)).toEqual([
      ...columns,
      CREATED_AT_COLUMN.name,
    ]);
  });

  it("is the 34 feature-only input columns plus the store-managed write time", () => {
    expect(FEATURE_ROW_COLUMNS).toHaveLength(34);
    expect(featureTableColumns()).toHaveLength(35);
  });
});

describe("ClickHouse outcome replica DDL", () => {
  it("is an append-only ReplacingMergeTree keyed by transaction and outcome id", () => {
    const ddl = createOutcomeTableStatement("spendlab");

    expect(ddl).toContain("CREATE TABLE IF NOT EXISTS spendlab.transaction_outcomes");
    expect(ddl).toContain("ENGINE = ReplacingMergeTree(received_at)");
    expect(ddl).toContain("ORDER BY (transaction_id, outcome_id)");
    expect(OUTCOME_TABLE).toBe("transaction_outcomes");
    expect(OUTCOME_TABLE_ENGINE).toBe("ReplacingMergeTree");
    expect(OUTCOME_SORT_KEY).toEqual(["transaction_id", "outcome_id"]);
  });

  it("stores the observation, the optional amount, and the append time", () => {
    const ddl = createOutcomeTableStatement("spendlab");

    expect(ddl).toContain("outcome_id String");
    expect(ddl).toContain("transaction_id String");
    expect(ddl).toContain("source LowCardinality(String)");
    expect(ddl).toContain("outcome LowCardinality(String)");
    expect(ddl).toContain("risk_type LowCardinality(String)");
    expect(ddl).toContain("observed_at DateTime64(3, 'UTC')");
    expect(ddl).toContain("amount_cents Nullable(Int64)");
    expect(ddl).toContain(
      `${OUTCOME_RECEIVED_AT_COLUMN.name} ${OUTCOME_RECEIVED_AT_COLUMN.type} DEFAULT ${OUTCOME_RECEIVED_AT_COLUMN.defaultExpression}`,
    );
    expect(OUTCOME_COLUMNS).toHaveLength(7);
    expect(outcomeTableColumns()).toHaveLength(8);
  });

  it("covers every outcome input exactly once, plus received_at", () => {
    const mapped = Object.keys(
      toClickHouseOutcomeRow({
        outcomeId: "outcome_1",
        transactionId: "txn_a",
        source: "chargeback",
        outcome: "bad",
        riskType: "velocity",
        observedAt: new Date("2025-04-14T10:32:00.000Z"),
        amountCents: 4_200,
      }),
    );

    expect(mapped).toEqual(OUTCOME_COLUMNS.map((column) => column.name));
    expect(outcomeTableColumns().map((column) => column.name)).toEqual([
      ...mapped,
      OUTCOME_RECEIVED_AT_COLUMN.name,
    ]);
  });

  it("validates the database and qualifies both outcome tables", () => {
    expect(qualifiedOutcomeTable("spendlab")).toBe("spendlab.transaction_outcomes");
    expect(qualifiedOutcomeIngestStateTable("spendlab")).toBe(
      "spendlab.outcome_ingest_state",
    );
    expect(outcomeTableParams("spendlab")).toEqual({
      database: "spendlab",
      table: "transaction_outcomes",
    });
    expect(outcomeIngestStateParams("spendlab")).toEqual({
      database: "spendlab",
      table: "outcome_ingest_state",
    });
    expect(() => qualifiedOutcomeTable("bad name")).toThrow(
      /invalid ClickHouse database name/,
    );
  });
});

describe("ClickHouse ingest-state DDL", () => {
  it("is a versioned ReplacingMergeTree keyed by the singleton id", () => {
    const ddl = createIngestStateStatement("spendlab");

    expect(ddl).toContain("CREATE TABLE IF NOT EXISTS spendlab.ingest_state");
    expect(ddl).toContain("ENGINE = ReplacingMergeTree(updated_at)");
    expect(ddl).toContain("ORDER BY (id)");
    expect(INGEST_STATE_TABLE).toBe("ingest_state");
    expect(INGEST_STATE_SORT_KEY).toEqual(["id"]);
    expect(INGEST_STATE_ROW_ID).toBe("current");
  });

  it("stores the watermark, the applied-event counter, and the write time", () => {
    const ddl = createIngestStateStatement("spendlab");

    expect(ddl).toContain("id LowCardinality(String)");
    expect(ddl).toContain("last_processed_event_at DateTime64(3, 'UTC')");
    expect(ddl).toContain("processed_event_count UInt64");
    expect(ddl).toContain("last_event_id String");
    expect(ddl).toContain("updated_at DateTime64(3, 'UTC')");
    expect(INGEST_STATE_COLUMNS).toHaveLength(5);
  });

  it("has an independent outcome state with the same shape and its own table", () => {
    const ddl = createOutcomeIngestStateStatement("spendlab");

    expect(ddl).toContain("CREATE TABLE IF NOT EXISTS spendlab.outcome_ingest_state");
    expect(ddl).toContain("ENGINE = ReplacingMergeTree(updated_at)");
    expect(ddl).toContain("ORDER BY (id)");
    expect(OUTCOME_INGEST_STATE_TABLE).toBe("outcome_ingest_state");
    expect(OUTCOME_INGEST_STATE_SORT_KEY).toEqual(["id"]);
    expect(OUTCOME_INGEST_STATE_ROW_ID).toBe("current");
    expect(OUTCOME_INGEST_STATE_COLUMNS).toEqual(INGEST_STATE_COLUMNS);
  });

  it("validates the database and qualifies the state tables", () => {
    expect(qualifiedIngestStateTable("spendlab")).toBe("spendlab.ingest_state");
    expect(ingestStateParams("spendlab")).toEqual({
      database: "spendlab",
      table: "ingest_state",
    });
    expect(() => qualifiedIngestStateTable("bad name")).toThrow(
      /invalid ClickHouse database name/,
    );
  });
});

describe("retired feature-column migration", () => {
  it("names the four columns phase 2 removed", () => {
    expect(RETIRED_FEATURE_COLUMNS).toEqual([
      "risk_outcome",
      "risk_type",
      "outcome_source",
      "label_matured_at",
    ]);
  });

  it("drops only the retired columns that are still present", () => {
    expect(
      dropRetiredFeatureColumnsStatements("spendlab", [
        "transaction_id",
        "risk_outcome",
        "label_matured_at",
      ]),
    ).toEqual([
      "ALTER TABLE spendlab.policy_feature_rows DROP COLUMN IF EXISTS risk_outcome",
      "ALTER TABLE spendlab.policy_feature_rows DROP COLUMN IF EXISTS label_matured_at",
    ]);
  });

  it("is a no-op for an already migrated table", () => {
    expect(
      dropRetiredFeatureColumnsStatements("spendlab", ["transaction_id", "risk_score"]),
    ).toEqual([]);
  });
});

describe("schema inspection helpers", () => {
  it("compares types without depending on whitespace", () => {
    expect(normalizeClickHouseType("DateTime64(3, 'UTC')")).toBe(
      normalizeClickHouseType("DateTime64(3,'UTC')"),
    );
    expect(normalizeClickHouseType("String")).not.toBe(
      normalizeClickHouseType("LowCardinality(String)"),
    );
  });

  it("parses a sorting key with or without parentheses", () => {
    expect(parseSortingKey("(feature_version, transaction_id)")).toEqual([
      "feature_version",
      "transaction_id",
    ]);
    expect(parseSortingKey("feature_version, transaction_id")).toEqual([
      "feature_version",
      "transaction_id",
    ]);
    expect(parseSortingKey("transaction_id")).toEqual(["transaction_id"]);
  });
});
