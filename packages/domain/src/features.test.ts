/**
 * The shared deterministic feature computation.
 *
 * These cases pin the semantics the reference seed and the simopt pipeline both
 * depend on: occurrence ordering, exclusive velocity windows, per-employee
 * duplicate detection, UTC spend-bucket keys, the z-score guardrails, and the
 * "no history" row.
 */

import { describe, expect, it } from "vitest";
import {
  DATASET_SEED,
  FEATURE_VERSION,
  REFERENCE_FINGERPRINT,
  amountZscoreOf,
  compareByOccurrence,
  computeFeatureRows,
  datasetFingerprint,
  featuresEqual,
  featuresWithoutHistory,
  timeFeatures,
  type ComputedFeatures,
  type FeatureComputationInput,
} from "./features";

/** A valid input row with test-friendly defaults. */
function row(overrides: Partial<FeatureComputationInput> = {}): FeatureComputationInput {
  return {
    transactionId: "txn_a",
    occurredAt: new Date("2025-03-10T09:00:00.000Z"),
    amountCents: 5_000,
    employeeId: "emp_001",
    departmentId: "dep_eng",
    employeeCountry: "US",
    merchantId: "mer_001",
    merchantCategory: "meals",
    merchantCountry: "US",
    ...overrides,
  };
}

function featuresOf(rows: FeatureComputationInput[]): Map<string, ComputedFeatures> {
  return new Map(computeFeatureRows(rows).map((item) => [item.transactionId, item.features]));
}

describe("dataset identity", () => {
  it("pins the documented seed, feature version, and fingerprint", () => {
    expect(DATASET_SEED).toBe(1337);
    expect(FEATURE_VERSION).toBe("features-v1");
    expect(REFERENCE_FINGERPRINT).toBe(
      "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb",
    );
  });

  it("hashes the documented six-field object", () => {
    const input = {
      seed: DATASET_SEED,
      featureVersion: FEATURE_VERSION,
      rows: 2,
      totalAmountCents: 900,
      first: "txn_a",
      last: "txn_b",
    };
    expect(datasetFingerprint(input)).toBe(datasetFingerprint({ ...input }));
    expect(datasetFingerprint(input)).not.toBe(datasetFingerprint({ ...input, rows: 3 }));
  });
});

describe("compareByOccurrence", () => {
  it("orders by occurrence time, then by transaction id", () => {
    const ordered = [
      row({ transactionId: "txn_b", occurredAt: new Date("2025-03-10T09:00:00.000Z") }),
      row({ transactionId: "txn_d", occurredAt: new Date("2025-03-10T09:00:00.000Z") }),
      row({ transactionId: "txn_a", occurredAt: new Date("2025-03-09T23:59:00.000Z") }),
      row({ transactionId: "txn_c", occurredAt: new Date("2025-03-10T09:00:00.000Z") }),
    ]
      .sort(compareByOccurrence)
      .map((item) => item.transactionId);

    expect(ordered).toEqual(["txn_a", "txn_b", "txn_c", "txn_d"]);
  });
});

describe("timeFeatures", () => {
  it("derives the UTC hour, weekday, and weekend flag", () => {
    // 2025-03-10 is a Monday.
    expect(timeFeatures(new Date("2025-03-10T09:15:00.000Z"))).toEqual({
      hourOfDay: 9,
      dayOfWeek: 1,
      isWeekend: false,
    });
    expect(timeFeatures(new Date("2025-03-15T23:59:00.000Z"))).toMatchObject({
      hourOfDay: 23,
      dayOfWeek: 6,
      isWeekend: true,
    });
    expect(timeFeatures(new Date("2025-03-16T00:00:00.000Z"))).toMatchObject({
      hourOfDay: 0,
      dayOfWeek: 0,
      isWeekend: true,
    });
  });
});

describe("amountZscoreOf", () => {
  it("returns 0 when there are fewer than three prior amounts", () => {
    expect(amountZscoreOf([], 10_000)).toBe(0);
    expect(amountZscoreOf([1_000, 2_000], 10_000)).toBe(0);
  });

  it("returns 0 when the prior amounts do not vary", () => {
    expect(amountZscoreOf([5_000, 5_000, 5_000], 9_000)).toBe(0);
  });

  it("rounds to four decimals", () => {
    // mean 2,000; population sd sqrt(((1000^2)*2)/3) = 816.4966; z = 3000/816.4966.
    expect(amountZscoreOf([1_000, 2_000, 3_000], 5_000)).toBe(3.6742);
    expect(amountZscoreOf([1_000, 2_000, 3_000], 2_000)).toBe(0);
  });
});

describe("computeFeatureRows", () => {
  it("returns rows in occurrence order", () => {
    const rows = computeFeatureRows([
      row({ transactionId: "txn_c", occurredAt: new Date("2025-03-11T00:00:00.000Z") }),
      row({ transactionId: "txn_a", occurredAt: new Date("2025-03-10T00:00:00.000Z") }),
      row({ transactionId: "txn_b", occurredAt: new Date("2025-03-10T00:00:00.000Z") }),
    ]);

    expect(rows.map((item) => item.transactionId)).toEqual(["txn_a", "txn_b", "txn_c"]);
  });

  it("accumulates the spend aggregates inside their UTC buckets", () => {
    const features = featuresOf([
      row({ transactionId: "a", amountCents: 1_000 }),
      // Same employee and merchant category, same day: both aggregates grow.
      row({ transactionId: "b", occurredAt: new Date("2025-03-10T18:00:00.000Z"), amountCents: 2_000 }),
      // Next day, same month: only the monthly aggregates grow.
      row({ transactionId: "c", occurredAt: new Date("2025-03-11T09:00:00.000Z"), amountCents: 4_000 }),
      // Other employee, same department and day: the department total includes it.
      row({
        transactionId: "d",
        employeeId: "emp_002",
        occurredAt: new Date("2025-03-11T10:00:00.000Z"),
        amountCents: 8_000,
      }),
      // Next month resets every monthly bucket.
      row({ transactionId: "e", occurredAt: new Date("2025-04-01T09:00:00.000Z"), amountCents: 16_000 }),
    ]);

    expect(features.get("a")).toMatchObject({
      employeeDailySpendCents: 1_000,
      employeeMonthlySpendCents: 1_000,
      departmentMonthlySpendCents: 1_000,
      employeeCategoryMonthlySpendCents: 1_000,
    });
    expect(features.get("b")).toMatchObject({
      employeeDailySpendCents: 3_000,
      employeeMonthlySpendCents: 3_000,
      departmentMonthlySpendCents: 3_000,
      employeeCategoryMonthlySpendCents: 3_000,
    });
    expect(features.get("c")).toMatchObject({
      employeeDailySpendCents: 4_000,
      employeeMonthlySpendCents: 7_000,
      departmentMonthlySpendCents: 7_000,
      employeeCategoryMonthlySpendCents: 7_000,
    });
    expect(features.get("d")).toMatchObject({
      employeeDailySpendCents: 8_000,
      employeeMonthlySpendCents: 8_000,
      // emp_001 put 7,000 into dep_eng this month before emp_002's 8,000.
      departmentMonthlySpendCents: 15_000,
      employeeCategoryMonthlySpendCents: 8_000,
    });
    expect(features.get("e")).toMatchObject({
      employeeDailySpendCents: 16_000,
      employeeMonthlySpendCents: 16_000,
      departmentMonthlySpendCents: 16_000,
      employeeCategoryMonthlySpendCents: 16_000,
    });
  });

  it("counts only strictly earlier rows inside the velocity windows", () => {
    const features = featuresOf([
      row({ transactionId: "a", occurredAt: new Date("2025-03-10T09:00:00.000Z") }),
      // Same instant as `a`: rows that share a timestamp never count each other.
      row({ transactionId: "b", occurredAt: new Date("2025-03-10T09:00:00.000Z") }),
      // 24h boundary is exclusive: exactly 24h later does not count `a`.
      row({ transactionId: "c", occurredAt: new Date("2025-03-11T09:00:00.000Z") }),
      // Inside 24h of `c`, outside 24h of `a`.
      row({ transactionId: "d", occurredAt: new Date("2025-03-11T20:00:00.000Z") }),
      // Inside 7d of everything, outside 24h of `c` and `d`.
      row({ transactionId: "e", occurredAt: new Date("2025-03-14T09:00:00.000Z") }),
    ]);

    expect(features.get("a")).toMatchObject({ employeeTxnCount24h: 0, employeeTxnCount7d: 0 });
    expect(features.get("b")).toMatchObject({ employeeTxnCount24h: 0, employeeTxnCount7d: 0 });
    expect(features.get("c")).toMatchObject({ employeeTxnCount24h: 0, employeeTxnCount7d: 2 });
    expect(features.get("d")).toMatchObject({ employeeTxnCount24h: 1, employeeTxnCount7d: 3 });
    expect(features.get("e")).toMatchObject({ employeeTxnCount24h: 0, employeeTxnCount7d: 4 });
  });

  it("counts prior rows at the same merchant inside 30 days", () => {
    const features = featuresOf([
      row({ transactionId: "a", occurredAt: new Date("2025-03-01T09:00:00.000Z") }),
      row({ transactionId: "b", merchantId: "mer_002", occurredAt: new Date("2025-03-02T09:00:00.000Z") }),
      row({ transactionId: "c", occurredAt: new Date("2025-03-10T09:00:00.000Z") }),
      // Exactly 30 days after `a`: the window is exclusive, so only `c` counts.
      row({ transactionId: "d", occurredAt: new Date("2025-03-31T09:00:00.000Z") }),
    ]);

    expect(features.get("a")).toMatchObject({ employeeMerchantTxnCount30d: 0 });
    expect(features.get("c")).toMatchObject({ employeeMerchantTxnCount30d: 1 });
    expect(features.get("d")).toMatchObject({ employeeMerchantTxnCount30d: 1 });
  });

  it("counts duplicates by employee, merchant, and amount inside 48 hours", () => {
    const features = featuresOf([
      row({ transactionId: "a", occurredAt: new Date("2025-03-10T09:00:00.000Z"), amountCents: 6_000 }),
      // Different amount: not a duplicate.
      row({ transactionId: "b", occurredAt: new Date("2025-03-10T10:00:00.000Z"), amountCents: 6_100 }),
      // Same employee, merchant, and amount: a duplicate of `a`.
      row({ transactionId: "c", occurredAt: new Date("2025-03-10T11:00:00.000Z"), amountCents: 6_000 }),
      // Same as `c` but a different employee: not a duplicate.
      row({
        transactionId: "d",
        employeeId: "emp_002",
        occurredAt: new Date("2025-03-10T12:00:00.000Z"),
        amountCents: 6_000,
      }),
      // Outside 48h of `a` and `c`.
      row({ transactionId: "e", occurredAt: new Date("2025-03-20T12:00:00.000Z"), amountCents: 6_000 }),
    ]);

    expect(features.get("a")).toMatchObject({ duplicateCount48h: 0 });
    expect(features.get("b")).toMatchObject({ duplicateCount48h: 0 });
    expect(features.get("c")).toMatchObject({ duplicateCount48h: 1 });
    expect(features.get("d")).toMatchObject({ duplicateCount48h: 0 });
    expect(features.get("e")).toMatchObject({ duplicateCount48h: 0 });
  });

  it("flags a merchant the employee has never used and a country mismatch", () => {
    const features = featuresOf([
      row({ transactionId: "a", merchantId: "mer_001", merchantCountry: "US", employeeCountry: "US" }),
      row({ transactionId: "b", merchantId: "mer_001", merchantCountry: "GB", employeeCountry: "US" }),
      row({ transactionId: "c", merchantId: "mer_002", merchantCountry: "US", employeeCountry: "US" }),
    ]);

    expect(features.get("a")).toMatchObject({ isNewMerchant: true, countryMismatch: false });
    expect(features.get("b")).toMatchObject({ isNewMerchant: false, countryMismatch: true });
    expect(features.get("c")).toMatchObject({ isNewMerchant: true, countryMismatch: false });
  });

  it("scores an amount against the employee's prior amounts in the same category", () => {
    const features = featuresOf([
      row({ transactionId: "a", merchantCategory: "software", amountCents: 10_000 }),
      row({ transactionId: "b", merchantCategory: "software", amountCents: 11_000 }),
      // A different category has no history of its own.
      row({ transactionId: "c", merchantCategory: "meals", amountCents: 40_000 }),
      row({ transactionId: "d", merchantCategory: "software", amountCents: 12_000 }),
      // Fourth software row: three priors, so the z-score is computed.
      row({ transactionId: "e", merchantCategory: "software", amountCents: 40_000 }),
    ]);

    expect(features.get("a")).toMatchObject({ amountZscore: 0 });
    expect(features.get("c")).toMatchObject({ amountZscore: 0 });
    expect(features.get("e")?.amountZscore).toBeGreaterThan(3);
  });

  it("is independent of the order the caller hands rows in", () => {
    const rows = [
      row({ transactionId: "txn_c", occurredAt: new Date("2025-03-11T00:00:00.000Z"), amountCents: 7_000 }),
      row({ transactionId: "txn_a", occurredAt: new Date("2025-03-10T00:00:00.000Z"), amountCents: 3_000 }),
      row({ transactionId: "txn_b", occurredAt: new Date("2025-03-10T00:00:00.000Z"), amountCents: 5_000 }),
    ];

    const forward = computeFeatureRows(rows);
    const backward = computeFeatureRows([...rows].reverse());

    expect(backward).toEqual(forward);
  });

  it("does not mutate its input", () => {
    const rows = [row({ transactionId: "txn_a" }), row({ transactionId: "txn_b" })];
    const copy = rows.map((item) => ({ ...item }));

    computeFeatureRows(rows);

    expect(rows).toEqual(copy);
  });
});

describe("featuresWithoutHistory", () => {
  it("treats the current amount as the whole window and counts nothing", () => {
    expect(
      featuresWithoutHistory({
        occurredAt: new Date("2025-03-10T09:00:00.000Z"),
        amountCents: 4_200,
        employeeCountry: "US",
        merchantCountry: "DE",
      }),
    ).toEqual({
      hourOfDay: 9,
      dayOfWeek: 1,
      isWeekend: false,
      employeeDailySpendCents: 4_200,
      employeeMonthlySpendCents: 4_200,
      departmentMonthlySpendCents: 4_200,
      employeeCategoryMonthlySpendCents: 4_200,
      employeeTxnCount24h: 0,
      employeeTxnCount7d: 0,
      employeeMerchantTxnCount30d: 0,
      duplicateCount48h: 0,
      amountZscore: 0,
      isNewMerchant: true,
      countryMismatch: true,
    });
  });
});

describe("featuresEqual", () => {
  const base = featuresWithoutHistory({
    occurredAt: new Date("2025-03-10T09:00:00.000Z"),
    amountCents: 4_200,
    employeeCountry: "US",
    merchantCountry: "US",
  });

  it("accepts identical feature sets", () => {
    expect(featuresEqual(base, { ...base })).toBe(true);
  });

  it("reports every changed field", () => {
    for (const key of Object.keys(base) as (keyof ComputedFeatures)[]) {
      const value = base[key];
      const mutated = typeof value === "boolean" ? !value : value + 1;
      expect(featuresEqual(base, { ...base, [key]: mutated })).toBe(false);
    }
  });
});
