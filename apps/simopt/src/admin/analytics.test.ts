/**
 * ClickHouse analytics reset (task 3.2; outcome tables in `transaction-outcomes`
 * phase 2).
 *
 * Reset must clear all four analytics tables — the feature rows, the outcome
 * replica, and both ingest states — and report what it removed before clearing
 * them. There is no fifth table: the dataset metadata is derived from the rows.
 */

import { describe, expect, it } from "vitest";
import { FEATURE_VERSION } from "@spendlab/domain/features";
import { createFakeClickHouse } from "../clickhouse/testing.js";
import {
  createClickHouseAnalyticsResetter,
  selectFeatureRowCountSql,
  selectOutcomeRowCountSql,
  selectOutcomeProcessedEventsSql,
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

function storedOutcome(outcomeId: string): Record<string, unknown> {
  return {
    outcome_id: outcomeId,
    transaction_id: "txn_a",
    source: "chargeback",
    outcome: "bad",
    risk_type: "velocity",
    observed_at: "2025-04-14 10:32:00.000",
    amount_cents: null,
  };
}

describe("truncate SQL", () => {
  it("truncates both data tables and both ingest states, and nothing else", () => {
    expect(truncateStatements("spendlab")).toEqual([
      "TRUNCATE TABLE IF EXISTS spendlab.policy_feature_rows",
      "TRUNCATE TABLE IF EXISTS spendlab.transaction_outcomes",
      "TRUNCATE TABLE IF EXISTS spendlab.ingest_state",
      "TRUNCATE TABLE IF EXISTS spendlab.outcome_ingest_state",
    ]);
    // The pre-truncate reads are FINAL, like every other analytics read.
    expect(selectFeatureRowCountSql("spendlab")).toContain("FINAL");
    expect(selectOutcomeRowCountSql("spendlab")).toContain("FINAL");
    expect(selectProcessedEventsSql("spendlab")).toContain("FINAL");
    expect(selectOutcomeProcessedEventsSql("spendlab")).toContain("FINAL");
  });
});

describe("createClickHouseAnalyticsResetter", () => {
  it("reports the rows and both watermarks it removed, then empties all four tables", async () => {
    const fake = createFakeClickHouse();
    await fake.executor.insert("spendlab.policy_feature_rows", [
      storedRow("txn_a"),
      storedRow("txn_b"),
    ]);
    await fake.executor.insert("spendlab.transaction_outcomes", [
      storedOutcome("outcome_a"),
    ]);
    await fake.executor.insert("spendlab.ingest_state", [
      {
        last_processed_event_at: "2025-01-15 12:00:00.000",
        processed_event_count: 30_010,
        last_event_id: "event-last",
        updated_at: "2026-01-02 03:04:05.000",
      },
    ]);
    await fake.executor.insert("spendlab.outcome_ingest_state", [
      {
        last_processed_event_at: "2025-01-15 12:00:09.000",
        processed_event_count: 1,
        last_event_id: "event-outcome-a",
        updated_at: "2026-01-02 03:04:06.000",
      },
    ]);

    const resetter = createClickHouseAnalyticsResetter({
      settings: SETTINGS,
      executor: fake.executor,
    });

    await expect(resetter.truncate()).resolves.toEqual({
      featureRows: 2,
      outcomeRows: 1,
      processedEvents: 30_010,
      outcomeProcessedEvents: 1,
    });
    expect(fake.featureRows.size).toBe(0);
    expect(fake.outcomeRows.size).toBe(0);
    expect(fake.ingestState).toBeUndefined();
    expect(fake.outcomeIngestState).toBeUndefined();
    expect(fake.commands).toEqual(truncateStatements("spendlab"));
  });

  it("reports zero on an already-empty store", async () => {
    const fake = createFakeClickHouse();
    const resetter = createClickHouseAnalyticsResetter({
      settings: SETTINGS,
      executor: fake.executor,
    });

    await expect(resetter.truncate()).resolves.toEqual({
      featureRows: 0,
      outcomeRows: 0,
      processedEvents: 0,
      outcomeProcessedEvents: 0,
    });
  });

  it("fails the truncate when ClickHouse is not configured, so the reset returns 500", async () => {
    const resetter = createClickHouseAnalyticsResetter({
      settings: { url: undefined, database: "spendlab", username: undefined, password: undefined },
    });

    await expect(resetter.truncate()).rejects.toThrow("CLICKHOUSE_URL is not set");
  });
});
