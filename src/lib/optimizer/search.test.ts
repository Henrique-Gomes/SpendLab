import { describe, expect, it } from "vitest";
import { runOptimizer } from "./search";
import { defaultPolicyConfig } from "../domain/policy";
import type { ScoredRow } from "../domain/metrics";

function row(index: number, occurredAt: string, hourOfDay: number): ScoredRow {
  return {
    transactionId: `txn_${index}`,
    occurredAt: new Date(occurredAt),
    employeeId: `emp_${index % 10}`,
    employeeName: "Test Employee",
    departmentId: "dep_1",
    departmentName: "Test",
    seniority: "IC",
    employeeCountry: "US",
    merchantId: "mer_1",
    merchantName: "Test Merchant",
    merchantCategory: "software",
    merchantCountry: "US",
    approvedVendor: false,
    amountCents: 1_000,
    currency: "USD",
    hourOfDay,
    dayOfWeek: 1,
    isWeekend: false,
    employeeDailySpendCents: 1_000,
    employeeMonthlySpendCents: 1_000,
    departmentMonthlySpendCents: 1_000,
    employeeCategoryMonthlySpendCents: 1_000,
    employeeTxnCount24h: 0,
    employeeTxnCount7d: 0,
    employeeMerchantTxnCount30d: 0,
    duplicateCount48h: 0,
    amountZscore: 0,
    isNewMerchant: false,
    countryMismatch: false,
    isStory: false,
    expectedAction: "allow",
    riskType: "none",
    riskScore: 0,
  };
}

function input() {
  const rows = [
    ...Array.from({ length: 30 }, (_, index) => row(index, "2025-02-03T12:00:00Z", 12)),
    ...Array.from({ length: 30 }, (_, index) => row(index + 30, "2025-02-04T23:00:00Z", 23)),
    ...Array.from({ length: 30 }, (_, index) => row(index + 60, "2025-08-03T12:00:00Z", 12)),
    ...Array.from({ length: 30 }, (_, index) => row(index + 90, "2025-08-04T23:00:00Z", 23)),
  ];
  return {
    baseline: structuredClone(defaultPolicyConfig),
    rows,
    selectedKnobIds: ["rules.afterHours"],
    targetReviewReduction: 0.5,
    minReviewReduction: 0.2,
    maxBadApprovalRelative: 0.05,
    maxFalseRejectionDelta: 0.01,
    maxDenyRateDelta: 0.01,
    seed: 1337,
    maxEvaluations: 20,
    maxWallClockMs: 5_000,
    dataset: {
      featureVersion: "test",
      fingerprint: "test",
      rows: rows.length,
      asOf: "2025-12-01T00:00:00Z",
    },
  };
}

describe("optimizer search", () => {
  it("finds a feasible toggle that removes unnecessary reviews", () => {
    const result = runOptimizer(input());
    expect(result.feasibility.feasible).toBe(true);
    expect(result.baseline.all.reviewRate).toBe(0.5);
    expect(result.candidate.all.reviewRate).toBe(0);
    expect(result.policyDiffs).toEqual([
      expect.objectContaining({ path: "rules.afterHours", before: true, after: false }),
    ]);
    expect(result.budget.evaluations).toBeGreaterThan(0);
    expect(result.candidate.all.denyRate).toBe(0);
  });

  it("is deterministic for the same input and seed", () => {
    const first = runOptimizer(input());
    const second = runOptimizer(input());
    expect(first.candidate.hash).toBe(second.candidate.hash);
    expect(first.candidate.config).toEqual(second.candidate.config);
  });
});
