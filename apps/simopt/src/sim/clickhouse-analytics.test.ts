/**
 * ClickHouse simulation reader (task 2.2).
 *
 * Pins the read contract: every statement uses `FINAL`, the cutoff caps at `asOf`,
 * the reference order (`occurredAt`, then `transactionId`) is produced from any
 * storage order, and an empty store is `DATASET_NOT_SEEDED` rather than an empty
 * dataset.
 */

import { describe, expect, it } from "vitest";
import { FEATURE_VERSION } from "@spendlab/domain/features";
import { createFakeClickHouse, type FakeFeatureRow } from "../clickhouse/testing.js";
import type { ClickHouseStoredFeatureRow } from "../clickhouse/mapper.js";
import {
  selectLabelInputsSql,
  selectReplicaOutcomesForSql,
  selectReplicaOutcomesSql,
} from "../analytics/outcomes.js";
import {
  createClickHouseAnalyticsReader,
  orderFeatureRows,
  selectFeatureRowSql,
  selectFeatureRowsSql,
  toFeatureRow,
} from "./clickhouse-analytics.js";

const SETTINGS = {
  url: "http://127.0.0.1:8123",
  database: "spendlab",
  username: undefined,
  password: undefined,
};

/** A complete stored row (the mapper reads every column). */
function row(overrides: Partial<FakeFeatureRow> = {}): Record<string, unknown> {
  return {
    transaction_id: "txn_a",
    feature_version: FEATURE_VERSION,
    occurred_at: "2025-02-01 10:00:00.000",
    amount_cents: 4_200,
    currency: "USD",
    employee_id: "emp_001",
    employee_name: "Avery Chen",
    department_id: "dep_eng",
    department_name: "Engineering",
    seniority: "IC",
    employee_country: "US",
    merchant_id: "mer_001",
    merchant_name: "Northwind meals 001",
    merchant_category: "meals",
    merchant_country: "US",
    approved_vendor: false,
    hour_of_day: 10,
    day_of_week: 6,
    is_weekend: true,
    employee_daily_spend_cents: 4_200,
    employee_monthly_spend_cents: 4_200,
    department_monthly_spend_cents: 4_200,
    employee_category_monthly_spend_cents: 4_200,
    employee_txn_count_24h: 0,
    employee_txn_count_7d: 0,
    employee_merchant_txn_count_30d: 0,
    duplicate_count_48h: 0,
    amount_zscore: 0,
    is_new_merchant: true,
    country_mismatch: false,
    is_story: false,
    risk_score: 78,
    risk_engine_version: "risk-engine-sim@1",
    risk_score_as_of: "2025-02-01 10:00:00.000",
    ...overrides,
  };
}

function reader() {
  const fake = createFakeClickHouse();
  return {
    fake,
    reader: createClickHouseAnalyticsReader({
      settings: SETTINGS,
      executor: fake.executor,
    }),
  };
}

describe("SQL shape", () => {
  it("uses FINAL on every feature read", () => {
    for (const statement of [
      selectFeatureRowsSql("spendlab", false),
      selectFeatureRowsSql("spendlab", true),
      selectFeatureRowSql("spendlab"),
    ]) {
      expect(statement).toContain("FINAL");
      expect(statement).toContain("spendlab.policy_feature_rows");
    }
    // The range read is ordered by occurrence time, the id breaking ties.
    expect(selectFeatureRowsSql("spendlab", true)).toContain(
      "ORDER BY occurred_at ASC, transaction_id ASC",
    );
  });

  it("orders rows by occurrence time, then transaction id", () => {
    const rows = [
      { transactionId: "txn_b", occurredAt: new Date("2025-02-01T10:00:00.000Z") },
      { transactionId: "txn_a", occurredAt: new Date("2025-02-01T10:00:00.000Z") },
      { transactionId: "txn_c", occurredAt: new Date("2025-01-01T10:00:00.000Z") },
    ];
    expect(orderFeatureRows(rows).map((entry) => entry.transactionId)).toEqual([
      "txn_c",
      "txn_a",
      "txn_b",
    ]);
  });
});

describe("createClickHouseAnalyticsReader", () => {
  it("reports DATASET_NOT_SEEDED for an empty store", async () => {
    const { reader: analytics } = reader();

    await expect(analytics.getFeatureMeta()).rejects.toThrow("DATASET_NOT_SEEDED");
    await expect(analytics.findFeatureMeta()).resolves.toBeNull();
    await expect(analytics.loadFeatureRows()).rejects.toThrow("DATASET_NOT_SEEDED");
    expect(analytics.configured).toBe(true);
    expect(analytics.envVar).toBe("CLICKHOUSE_URL");
  });

  it("derives the dataset metadata from the rows", async () => {
    const { fake, reader: analytics } = reader();
    await fake.executor.insert("spendlab.policy_feature_rows", [
      row({ transaction_id: "txn_a", occurred_at: "2025-02-01 10:00:00.000" }),
      row({ transaction_id: "txn_b", occurred_at: "2025-03-01 10:00:00.000" }),
    ]);

    const meta = await analytics.getFeatureMeta();
    expect(meta).toMatchObject({
      featureVersion: FEATURE_VERSION,
      rowCount: 2,
      lastTransactionAt: new Date("2025-03-01T10:00:00.000Z"),
      labelAsOf: new Date("2026-02-28T23:59:59.999Z"),
    });
    expect(meta.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it("returns the rows in reference order and maps every field", async () => {
    const { fake, reader: analytics } = reader();
    // The fake returns insertion order; the reader must order the ties itself.
    await fake.executor.insert("spendlab.policy_feature_rows", [
      row({ transaction_id: "txn_b", occurred_at: "2025-02-01 10:00:00.000" }),
      row({ transaction_id: "txn_a", occurred_at: "2025-02-01 10:00:00.000" }),
      row({ transaction_id: "txn_c", occurred_at: "2025-01-01 10:00:00.000" }),
    ]);

    const { rows, meta } = await analytics.loadFeatureRows();
    expect(rows.map((entry) => entry.transactionId)).toEqual(["txn_c", "txn_a", "txn_b"]);
    expect(meta.rowCount).toBe(3);
    expect(rows[0]).toMatchObject({
      transactionId: "txn_c",
      featureVersion: FEATURE_VERSION,
      amountCents: 4_200,
      createdAt: new Date("2026-01-01T00:00:00.001Z"),
    });
  });

  it("caps `to` at `asOf` and applies the optional `from`", async () => {
    const { fake, reader: analytics } = reader();
    await fake.executor.insert("spendlab.policy_feature_rows", [
      row({ transaction_id: "txn_jan", occurred_at: "2025-01-15 10:00:00.000" }),
      row({ transaction_id: "txn_feb", occurred_at: "2025-02-15 10:00:00.000" }),
      row({ transaction_id: "txn_mar", occurred_at: "2025-03-15 10:00:00.000" }),
    ]);

    const capped = await analytics.loadFeatureRows({
      asOf: new Date("2025-02-20T00:00:00.000Z"),
      to: new Date("2025-12-31T00:00:00.000Z"),
    });
    expect(capped.rows.map((entry) => entry.transactionId)).toEqual(["txn_jan", "txn_feb"]);

    const ranged = await analytics.loadFeatureRows({
      from: new Date("2025-02-01T00:00:00.000Z"),
      to: new Date("2025-02-28T00:00:00.000Z"),
    });
    expect(ranged.rows.map((entry) => entry.transactionId)).toEqual(["txn_feb"]);

    // The metadata still describes the whole dataset.
    expect(ranged.meta.rowCount).toBe(3);
  });

  it("reads one transaction by id", async () => {
    const { fake, reader: analytics } = reader();
    await fake.executor.insert("spendlab.policy_feature_rows", [
      row({ transaction_id: "txn_a" }),
      row({ transaction_id: "txn_b" }),
    ]);

    await expect(analytics.findFeatureRow("txn_b")).resolves.toMatchObject({
      transactionId: "txn_b",
    });
    await expect(analytics.findFeatureRow("txn_missing")).resolves.toBeNull();
  });

  it("reads the outcome replica for the label view (whole and by transaction)", async () => {
    const { fake, reader: analytics } = reader();
    await fake.executor.insert("spendlab.transaction_outcomes", [
      {
        outcome_id: "oe_txn_a",
        transaction_id: "txn_a",
        source: "chargeback",
        outcome: "bad",
        risk_type: "velocity",
        observed_at: "2025-05-02 10:00:00.000",
        amount_cents: 4_200,
      },
      {
        outcome_id: "oe_txn_b",
        transaction_id: "txn_b",
        source: "manager_override",
        outcome: "clean",
        risk_type: "none",
        observed_at: "2025-02-02 10:00:00.000",
        amount_cents: null,
      },
    ]);

    const all = await analytics.loadOutcomeRows();
    expect(all.map((outcome) => outcome.outcomeId)).toEqual(["oe_txn_a", "oe_txn_b"]);
    expect(all[0]).toEqual({
      outcomeId: "oe_txn_a",
      transactionId: "txn_a",
      source: "chargeback",
      outcome: "bad",
      riskType: "velocity",
      observedAt: new Date("2025-05-02T10:00:00.000Z"),
      amountCents: 4_200,
    });

    await expect(analytics.findOutcomeRows("txn_b")).resolves.toEqual([
      {
        outcomeId: "oe_txn_b",
        transactionId: "txn_b",
        source: "manager_override",
        outcome: "clean",
        riskType: "none",
        observedAt: new Date("2025-02-02T10:00:00.000Z"),
        amountCents: null,
      },
    ]);
    await expect(analytics.findOutcomeRows("txn_missing")).resolves.toEqual([]);
  });

  it("reports an empty replica instead of failing: no observation is a valid state", async () => {
    const { reader: analytics } = reader();

    await expect(analytics.loadOutcomeRows()).resolves.toEqual([]);
    await expect(analytics.findOutcomeRows("txn_a")).resolves.toEqual([]);
  });

  it("uses FINAL for the outcome and label-input reads", () => {
    for (const statement of [selectReplicaOutcomesSql("spendlab"), selectReplicaOutcomesForSql("spendlab")]) {
      expect(statement).toContain("FINAL");
      expect(statement).toContain("spendlab.transaction_outcomes");
    }
    const inputs = selectLabelInputsSql("spendlab");
    expect(inputs).toContain("FINAL");
    expect(inputs).toContain("spendlab.policy_feature_rows");
    expect(inputs).toContain("WHERE feature_version = {featureVersion:String}");
  });

  it("maps a stored row including createdAt", () => {
    const mapped = toFeatureRow({
      ...(row() as unknown as ClickHouseStoredFeatureRow),
      created_at: "2026-01-02 03:04:05.000",
    });
    expect(mapped.createdAt.toISOString()).toBe("2026-01-02T03:04:05.000Z");
  });
});
