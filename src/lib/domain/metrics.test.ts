import { describe, expect, it } from "vitest";
import { computeMetrics } from "./metrics";
import type { Decision } from "./evaluator";
import type { ScoredRow } from "./metrics";

function row(overrides: Partial<ScoredRow> = {}): ScoredRow {
  return {
    transactionId: "txn_1",
    occurredAt: new Date("2025-03-03T12:00:00Z"),
    employeeId: "emp_1",
    employeeName: "Employee",
    departmentId: "dep_1",
    departmentName: "Dept",
    seniority: "IC",
    employeeCountry: "US",
    merchantId: "mer_1",
    merchantName: "Merchant",
    merchantCategory: "software",
    merchantCountry: "US",
    approvedVendor: false,
    amountCents: 1_000,
    currency: "USD",
    hourOfDay: 12,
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
    ...overrides,
  };
}

function decision(action: "allow" | "review" | "deny"): Decision {
  return {
    action,
    primary: null,
    matched: [],
    suppressed: [],
    evaluations: [],
    approvals: [],
    reviewTier: null,
    reason: "test",
  };
}

describe("metrics", () => {
  it("computes review, bad-approval, and false-rejection rates", () => {
    const metrics = computeMetrics([
      { row: row({ expectedAction: "review" }), decision: decision("allow") },
      { row: row({ expectedAction: "allow" }), decision: decision("review") },
      { row: row({ expectedAction: "allow" }), decision: decision("deny") },
      { row: row({ transactionId: "txn_4" }), decision: decision("allow") },
    ]);
    expect(metrics.total).toBe(4);
    expect(metrics.allow).toBe(2);
    expect(metrics.review).toBe(1);
    expect(metrics.deny).toBe(1);
    expect(metrics.reviewRate).toBe(0.25);
    expect(metrics.badApprovals).toBe(1);
    expect(metrics.badApprovalRate).toBe(0.5);
    expect(metrics.falseRejections).toBe(2);
    expect(metrics.falseRejectionRate).toBe(0.5);
    expect(metrics.unnecessaryReviews).toBe(1);
    expect(metrics.reviewPrecision).toBe(0);
  });

  it("computes review cost from the decision mix", () => {
    const metrics = computeMetrics([
      { row: row({ transactionId: "a" }), decision: decision("review") },
      { row: row({ transactionId: "b" }), decision: decision("deny") },
      { row: row({ transactionId: "c" }), decision: decision("allow") },
    ]);
    expect(metrics.reviewCostCents).toBe(1_400);
  });
});
