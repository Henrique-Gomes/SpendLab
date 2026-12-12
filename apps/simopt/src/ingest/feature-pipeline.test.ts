/**
 * The feature pipeline's planner.
 *
 * The store owns the SQL; this suite owns the decisions: which rows change,
 * what the dataset metadata says, and the property the whole design rests on —
 * the plan depends on the persisted set, never on the order it is read in.
 */

import { describe, expect, it } from "vitest";
import {
  DATASET_SEED,
  FEATURE_VERSION,
  REFERENCE_FINGERPRINT,
  computeFeatureRows,
  featuresWithoutHistory,
  type ComputedFeatures,
} from "@spendlab/domain/features";
import { DEFAULT_LABEL_AS_OF } from "@spendlab/domain/labels";
import { RISK_ENGINE_VERSION } from "@spendlab/domain/risk-engine";
import { planFeatureRecompute, type StoredFeatureRow } from "./feature-pipeline.js";

interface Input {
  transactionId: string;
  occurredAt: string;
  amountCents: number;
  employeeId?: string;
  departmentId?: string;
  employeeCountry?: string;
  merchantId?: string;
  merchantCategory?: string;
  merchantCountry?: string;
}

function input(overrides: Input) {
  return {
    transactionId: overrides.transactionId,
    occurredAt: new Date(overrides.occurredAt),
    amountCents: overrides.amountCents,
    employeeId: overrides.employeeId ?? "emp_001",
    departmentId: overrides.departmentId ?? "dep_eng",
    employeeCountry: overrides.employeeCountry ?? "US",
    merchantId: overrides.merchantId ?? "mer_001",
    merchantCategory: overrides.merchantCategory ?? "meals",
    merchantCountry: overrides.merchantCountry ?? "US",
  };
}

/** A stored row whose computed columns still hold the no-history state. */
function inserted(overrides: Input): StoredFeatureRow {
  const row = input(overrides);
  return {
    ...row,
    stored: featuresWithoutHistory({
      occurredAt: row.occurredAt,
      amountCents: row.amountCents,
      employeeCountry: row.employeeCountry,
      merchantCountry: row.merchantCountry,
    }),
  };
}

/** A stored row whose computed columns already hold the recomputed state. */
function settled(rows: Input[], target: string): StoredFeatureRow {
  const inputs = rows.map(input);
  const computed = computeFeatureRows(inputs);
  const features = computed.find((row) => row.transactionId === target)?.features;
  if (features === undefined) throw new Error(`no computed row for ${target}`);
  const row = inputs.find((candidate) => candidate.transactionId === target);
  if (row === undefined) throw new Error(`no input row for ${target}`);
  return { ...row, stored: features };
}

/** A stored row whose computed columns are stale (all zeros). */
function stale(overrides: Input): StoredFeatureRow {
  return {
    ...input(overrides),
    stored: {
      hourOfDay: 0,
      dayOfWeek: 0,
      isWeekend: false,
      employeeDailySpendCents: 0,
      employeeMonthlySpendCents: 0,
      departmentMonthlySpendCents: 0,
      employeeCategoryMonthlySpendCents: 0,
      employeeTxnCount24h: 0,
      employeeTxnCount7d: 0,
      employeeMerchantTxnCount30d: 0,
      duplicateCount48h: 0,
      amountZscore: 0,
      isNewMerchant: false,
      countryMismatch: false,
    },
  };
}

function updatesOf(stored: StoredFeatureRow[]): Map<string, ComputedFeatures> {
  return new Map(
    planFeatureRecompute(FEATURE_VERSION, stored).updates.map((update) => [
      update.transactionId,
      update.features,
    ]),
  );
}

describe("planFeatureRecompute", () => {
  const rows: Input[] = [
    { transactionId: "txn_a", occurredAt: "2025-03-10T09:00:00.000Z", amountCents: 4_000 },
    { transactionId: "txn_b", occurredAt: "2025-03-10T12:00:00.000Z", amountCents: 6_000 },
    { transactionId: "txn_c", occurredAt: "2025-03-11T09:00:00.000Z", amountCents: 8_000 },
  ];

  it("updates only the rows whose computed columns moved", () => {
    const stored = [settled(rows, "txn_a"), inserted(rows[1]), inserted(rows[2])];
    const plan = planFeatureRecompute(FEATURE_VERSION, stored);
    const updated = new Set(plan.updates.map((update) => update.transactionId));

    // txn_a has no prior rows, so the no-history row already matches; txn_b and
    // txn_c see its history and must be rewritten.
    expect(updated.has("txn_a")).toBe(false);
    expect(updated.has("txn_b")).toBe(true);
    expect(updated.has("txn_c")).toBe(true);
  });

  it("computes the same features whichever order the rows are read in", () => {
    const stored = rows.map(inserted);

    const forward = updatesOf(stored);
    const backward = updatesOf([...stored].reverse());
    const shuffled = updatesOf([stored[1], stored[2], stored[0]]);

    expect(backward).toEqual(forward);
    expect(shuffled).toEqual(forward);
  });

  it("recomputes the aggregates and windows from the persisted rows", () => {
    const stored = rows.map(stale);
    const plan = planFeatureRecompute(FEATURE_VERSION, stored);

    // Every row is stale, so every row is rewritten.
    expect(plan.updates.map((update) => update.transactionId).sort()).toEqual([
      "txn_a",
      "txn_b",
      "txn_c",
    ]);

    const updated = updatesOf(stored);

    expect(updated.get("txn_a")).toMatchObject({
      employeeDailySpendCents: 4_000,
      employeeMonthlySpendCents: 4_000,
      departmentMonthlySpendCents: 4_000,
      employeeCategoryMonthlySpendCents: 4_000,
      employeeTxnCount24h: 0,
      employeeTxnCount7d: 0,
      employeeMerchantTxnCount30d: 0,
      duplicateCount48h: 0,
      isNewMerchant: true,
    });
    expect(updated.get("txn_b")).toMatchObject({
      employeeDailySpendCents: 10_000,
      employeeMonthlySpendCents: 10_000,
      employeeTxnCount24h: 1,
      employeeTxnCount7d: 1,
      employeeMerchantTxnCount30d: 1,
      isNewMerchant: false,
    });
    expect(updated.get("txn_c")).toMatchObject({
      employeeDailySpendCents: 8_000,
      employeeMonthlySpendCents: 18_000,
      // txn_b is 21 hours earlier, so it is inside the 24h window.
      employeeTxnCount24h: 1,
      employeeTxnCount7d: 2,
    });
  });

  it("derives the dataset metadata from the persisted rows", () => {
    const stored = rows.map(inserted);
    const plan = planFeatureRecompute(FEATURE_VERSION, stored);

    expect(plan.rowCount).toBe(3);
    expect(plan.totalAmountCents).toBe(18_000);
    expect(plan.meta).toMatchObject({
      featureVersion: FEATURE_VERSION,
      seed: DATASET_SEED,
      rowCount: 3,
      lastTransactionAt: new Date("2025-03-11T09:00:00.000Z"),
      labelAsOf: DEFAULT_LABEL_AS_OF,
      riskEngineVersion: RISK_ENGINE_VERSION,
    });
    expect(plan.meta.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(plan.meta.fingerprint).not.toBe(REFERENCE_FINGERPRINT);
  });
});
