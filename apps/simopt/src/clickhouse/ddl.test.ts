/**
 * ClickHouse DDL contract.
 *
 * The table layout is specified by `adopt-clickhouse-analytics`: one
 * `ReplacingMergeTree` keyed by `(feature_version, transaction_id)`, millisecond
 * UTC timestamps, integer cents, low-cardinality label strings, booleans, counts,
 * and the z-score. These tests pin the generated DDL so a refactor cannot
 * silently change the store, and pin the column list the mapper is checked
 * against.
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
  assertDatabaseIdentifier,
  createDatabaseStatement,
  createFeatureTableStatement,
  createIngestStateStatement,
  featureTableColumns,
  featureTableParams,
  ingestStateParams,
  normalizeClickHouseType,
  parseSortingKey,
  qualifiedFeatureTable,
  qualifiedIngestStateTable,
} from "./ddl.js";
import { toClickHouseFeatureRow } from "./mapper.js";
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

    for (const name of [
      "occurred_at",
      "label_matured_at",
      "risk_score_as_of",
      "created_at",
    ]) {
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
      "risk_outcome",
      "risk_type",
      "outcome_source",
    ]) {
      expect(ddl).toContain(`${name} LowCardinality(String)`);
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

  it("is the 38 input columns plus the store-managed write time", () => {
    expect(FEATURE_ROW_COLUMNS).toHaveLength(38);
    expect(featureTableColumns()).toHaveLength(39);
  });
});

describe("ClickHouse ingest-state DDL (task 2.3)", () => {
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

  it("validates the database and qualifies the table", () => {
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
