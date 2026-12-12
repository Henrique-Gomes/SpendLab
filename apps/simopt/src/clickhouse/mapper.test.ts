/**
 * Typed feature-row mapper.
 *
 * The mapper is the only place camelCase rows become ClickHouse snake_case rows,
 * so these tests pin the field-by-field translation of both the feature row and
 * the outcome replica, the millisecond UTC timestamp text, the nullable columns,
 * and the round trip back to the service shapes.
 */

import { describe, expect, it } from "vitest";
import type { FeatureRowInput } from "../ingest/feature-row.js";
import type { FeatureRow } from "../sim/types.js";
import { makeFeatureRow } from "../test-fixtures.js";
import {
  formatClickHouseDateTime,
  fromClickHouseFeatureRow,
  fromClickHouseOutcomeRow,
  parseClickHouseDateTime,
  toClickHouseFeatureRow,
  toClickHouseFeatureRows,
  toClickHouseOutcomeRow,
  toClickHouseOutcomeRows,
} from "./mapper.js";

/** A row with every optional field populated, as the seed produces it. */
function inputRow(overrides: Partial<FeatureRowInput> = {}): FeatureRowInput {
  // `FeatureRow` adds the store-managed createdAt; `FeatureRowInput` does not.
  const row: Partial<FeatureRow> = { ...makeFeatureRow(overrides) };
  delete row.createdAt;
  return row as FeatureRowInput;
}

describe("toClickHouseFeatureRow", () => {
  it("maps every field to its snake_case column", () => {
    const row = inputRow();
    const mapped = toClickHouseFeatureRow(row);

    expect(mapped).toMatchObject({
      transaction_id: "txn_1",
      feature_version: "features-v1",
      occurred_at: "2025-03-03 12:00:00.000",
      amount_cents: 1_000,
      currency: "USD",
      employee_id: "emp_1",
      employee_name: "Employee",
      department_id: "dep_1",
      department_name: "Dept",
      seniority: "IC",
      employee_country: "US",
      merchant_id: "mer_1",
      merchant_name: "Merchant",
      merchant_category: "software",
      merchant_country: "US",
      approved_vendor: false,
      hour_of_day: 12,
      day_of_week: 1,
      is_weekend: false,
      employee_daily_spend_cents: 1_000,
      employee_monthly_spend_cents: 1_000,
      department_monthly_spend_cents: 1_000,
      employee_category_monthly_spend_cents: 1_000,
      employee_txn_count_24h: 0,
      employee_txn_count_7d: 0,
      employee_merchant_txn_count_30d: 0,
      duplicate_count_48h: 0,
      amount_zscore: 0,
      is_new_merchant: false,
      country_mismatch: false,
      is_story: false,
      risk_score: 64,
      risk_engine_version: "risk-engine-sim@1",
      risk_score_as_of: "2025-03-03 12:00:00.000",
    });
  });

  it("keeps ClickHouse booleans as booleans", () => {
    const mapped = toClickHouseFeatureRow(
      inputRow({ approvedVendor: true, isWeekend: true, isNewMerchant: true, countryMismatch: true }),
    );

    expect(mapped.approved_vendor).toBe(true);
    expect(mapped.is_weekend).toBe(true);
    expect(mapped.is_new_merchant).toBe(true);
    expect(mapped.country_mismatch).toBe(true);
  });

  it("passes nulls through for the nullable columns", () => {
    const mapped = toClickHouseFeatureRow(
      inputRow({ riskScore: null, riskEngineVersion: null, riskScoreAsOf: null }),
    );

    expect(mapped.risk_score).toBeNull();
    expect(mapped.risk_engine_version).toBeNull();
    expect(mapped.risk_score_as_of).toBeNull();
  });

  it("maps a batch in order", () => {
    const rows = toClickHouseFeatureRows([
      inputRow({ transactionId: "txn_a" }),
      inputRow({ transactionId: "txn_b" }),
    ]);

    expect(rows.map((row) => row.transaction_id)).toEqual(["txn_a", "txn_b"]);
  });
});

describe("fromClickHouseFeatureRow", () => {
  it("round-trips every input field", () => {
    const original = inputRow();

    expect(fromClickHouseFeatureRow(toClickHouseFeatureRow(original))).toEqual(original);
  });

  it("round-trips nullable fields", () => {
    const original = inputRow({
      riskScore: null,
      riskEngineVersion: null,
      riskScoreAsOf: null,
    });

    expect(fromClickHouseFeatureRow(toClickHouseFeatureRow(original))).toEqual(original);
  });

  it("parses the canonical space-separated timestamp as UTC", () => {
    const mapped = toClickHouseFeatureRow(inputRow());

    // 12:00 UTC, never the host's local noon.
    expect(fromClickHouseFeatureRow(mapped).occurredAt.toISOString()).toBe(
      "2025-03-03T12:00:00.000Z",
    );
  });

  it("ignores the store-managed created_at on read", () => {
    const mapped = toClickHouseFeatureRow(inputRow());
    const restored = fromClickHouseFeatureRow({
      ...mapped,
      created_at: "2026-01-02 03:04:05.000",
    });

    expect(restored).toEqual(inputRow());
  });
});

describe("outcome replica mapping", () => {
  const observation = {
    outcomeId: "outcome_8b0f",
    transactionId: "txn_000001",
    source: "chargeback",
    outcome: "bad",
    riskType: "velocity",
    observedAt: new Date("2025-04-14T10:32:00.000Z"),
    amountCents: 4_200,
  };

  it("maps every field to its snake_case replica column", () => {
    expect(toClickHouseOutcomeRow(observation)).toEqual({
      outcome_id: "outcome_8b0f",
      transaction_id: "txn_000001",
      source: "chargeback",
      outcome: "bad",
      risk_type: "velocity",
      observed_at: "2025-04-14 10:32:00.000",
      amount_cents: 4_200,
    });
  });

  it("keeps a null amount and round-trips every field", () => {
    const mapped = toClickHouseOutcomeRow({ ...observation, amountCents: null });

    expect(mapped.amount_cents).toBeNull();
    expect(fromClickHouseOutcomeRow(mapped)).toEqual({ ...observation, amountCents: null });
  });

  it("maps a batch in order and ignores received_at on read", () => {
    const rows = toClickHouseOutcomeRows([
      { ...observation, outcomeId: "outcome_a" },
      { ...observation, outcomeId: "outcome_b" },
    ]);

    expect(rows.map((row) => row.outcome_id)).toEqual(["outcome_a", "outcome_b"]);
    expect(
      fromClickHouseOutcomeRow({ ...rows[0]!, received_at: "2026-01-01 00:00:00.000" })
        .outcomeId,
    ).toBe("outcome_a");
  });
});

describe("DateTime64 text", () => {
  it("formats millisecond UTC with a space separator", () => {
    expect(formatClickHouseDateTime(new Date("2025-03-03T12:00:00.123Z"))).toBe(
      "2025-03-03 12:00:00.123",
    );
    expect(formatClickHouseDateTime(new Date("2025-03-03T12:00:00.123456Z"))).toBe(
      "2025-03-03 12:00:00.123",
    );
  });

  it("rejects an invalid date", () => {
    expect(() => formatClickHouseDateTime(new Date(Number.NaN))).toThrow(/invalid Date/);
  });

  it("parses the canonical form, ISO Z, and ISO offsets", () => {
    const expected = "2025-03-03T12:00:00.000Z";

    expect(parseClickHouseDateTime("2025-03-03 12:00:00.000").toISOString()).toBe(expected);
    expect(parseClickHouseDateTime("2025-03-03 12:00:00").toISOString()).toBe(expected);
    expect(parseClickHouseDateTime("2025-03-03T12:00:00.000Z").toISOString()).toBe(expected);
    expect(parseClickHouseDateTime("2025-03-03T09:00:00.000-03:00").toISOString()).toBe(expected);
  });

  it("rejects an empty or unparseable timestamp", () => {
    expect(() => parseClickHouseDateTime("")).toThrow(/empty/);
    expect(() => parseClickHouseDateTime("not a date")).toThrow(/cannot parse/);
  });
});
