/**
 * ClickHouse analytics reset (task 3.2).
 *
 * Reset must clear both ClickHouse tables — the feature rows and the watermark —
 * and report what it removed before clearing them. There is no third table: the
 * dataset metadata is derived from the rows since task 2.3.
 */

import { describe, expect, it } from "vitest";
import { FEATURE_VERSION } from "@spendlab/domain/features";
import { createFakeClickHouse } from "../clickhouse/testing.js";
import {
  createClickHouseAnalyticsResetter,
  selectFeatureRowCountSql,
  selectProcessedEventsSql,
  truncateStatements,
} from "./analytics.js";

const SETTINGS = {
  url: "http://127.0.0.1:8123",
  database: "spendlab",
  username: undefined,
  password: undefined,
};

function storedRow(transactionId: string): Record<string, unknown> {
  return {
    transaction_id: transactionId,
    feature_version: FEATURE_VERSION,
    occurred_at: "2025-02-01 10:00:00.000",
    amount_cents: 4_200,
  };
}

describe("truncate SQL", () => {
  it("truncates the feature table and the ingest state, and nothing else", () => {
    expect(truncateStatements("spendlab")).toEqual([
      "TRUNCATE TABLE IF EXISTS spendlab.policy_feature_rows",
      "TRUNCATE TABLE IF EXISTS spendlab.ingest_state",
    ]);
    // The pre-truncate reads are FINAL, like every other feature read.
    expect(selectFeatureRowCountSql("spendlab")).toContain("FINAL");
    expect(selectProcessedEventsSql("spendlab")).toContain("FINAL");
  });
});

describe("createClickHouseAnalyticsResetter", () => {
  it("reports the rows and the watermark it removed, then empties both tables", async () => {
    const fake = createFakeClickHouse();
    await fake.executor.insert("spendlab.policy_feature_rows", [
      storedRow("txn_a"),
      storedRow("txn_b"),
    ]);
    await fake.executor.insert("spendlab.ingest_state", [
      {
        last_processed_event_at: "2025-01-15 12:00:00.000",
        processed_event_count: 30_010,
        last_event_id: "event-last",
        updated_at: "2026-01-02 03:04:05.000",
      },
    ]);

    const resetter = createClickHouseAnalyticsResetter({
      settings: SETTINGS,
      executor: fake.executor,
    });

    await expect(resetter.truncate()).resolves.toEqual({
      featureRows: 2,
      processedEvents: 30_010,
    });
    expect(fake.featureRows.size).toBe(0);
    expect(fake.ingestState).toBeUndefined();
    expect(fake.commands).toEqual([
      "TRUNCATE TABLE IF EXISTS spendlab.policy_feature_rows",
      "TRUNCATE TABLE IF EXISTS spendlab.ingest_state",
    ]);
  });

  it("reports zero on an already-empty store", async () => {
    const fake = createFakeClickHouse();
    const resetter = createClickHouseAnalyticsResetter({
      settings: SETTINGS,
      executor: fake.executor,
    });

    await expect(resetter.truncate()).resolves.toEqual({ featureRows: 0, processedEvents: 0 });
  });

  it("fails the truncate when ClickHouse is not configured, so the reset returns 500", async () => {
    const resetter = createClickHouseAnalyticsResetter({
      settings: { url: undefined, database: "spendlab", username: undefined, password: undefined },
    });

    await expect(resetter.truncate()).rejects.toThrow("CLICKHOUSE_URL is not set");
  });
});
