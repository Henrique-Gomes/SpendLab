import { describe, expect, it } from "vitest";
import { computeMetrics, metricsDelta } from "./metrics";
import type { Decision } from "./evaluator";
import type { Metrics, ScoredRow } from "./metrics";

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
    riskType: "none",
    riskScore: 0,
    riskOutcome: "clean",
    ...overrides,
  };
}

function metrics(overrides: Partial<Metrics> = {}): Metrics {
  return {
    total: 100,
    labeled: 100,
    unknown: 0,
    coverage: 1,
    allow: 30,
    review: 60,
    deny: 10,
    allowRate: 0.3,
    reviewRate: 0.6,
    denyRate: 0.1,
    badApprovals: 10,
    badApprovalRate: 0.25,
    badApprovalAmountCents: 10_000,
    reviewCostCents: 74_000,
    falseRejections: 5,
    falseRejectionRate: 0.05,
    unnecessaryReviews: 5,
    unnecessaryReviewRate: 0.05,
    reviewPrecision: 0.8,
    riskCatchRate: 0.9,
    spendCoverage: 0.4,
    approvedAmountCents: 40_000,
    totalAmountCents: 100_000,
    byCategory: [],
    topReasons: [],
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
  it("computes review, bad-approval, and false-rejection rates over matured labels", () => {
    const metrics = computeMetrics([
      { row: row({ riskOutcome: "bad" }), decision: decision("allow") },
      { row: row({ riskOutcome: "clean" }), decision: decision("review") },
      { row: row({ riskOutcome: "clean" }), decision: decision("deny") },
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
    expect(metrics.labeled).toBe(4);
    expect(metrics.unknown).toBe(0);
    expect(metrics.coverage).toBe(1);
  });

  it("computes review cost from the decision mix", () => {
    const metrics = computeMetrics([
      { row: row({ transactionId: "a" }), decision: decision("review") },
      { row: row({ transactionId: "b" }), decision: decision("deny") },
      { row: row({ transactionId: "c" }), decision: decision("allow") },
    ]);
    expect(metrics.reviewCostCents).toBe(1_400);
  });

  it("excludes unknown rows from label-dependent rates but keeps them in the decision mix", () => {
    const metrics = computeMetrics([
      { row: row({ transactionId: "allow_unknown", riskOutcome: "unknown" }), decision: decision("allow") },
      { row: row({ transactionId: "allow_bad", riskOutcome: "bad" }), decision: decision("allow") },
      { row: row({ transactionId: "allow_clean", riskOutcome: "clean" }), decision: decision("allow") },
      { row: row({ transactionId: "review_unknown", riskOutcome: "unknown" }), decision: decision("review") },
      { row: row({ transactionId: "deny_clean", riskOutcome: "clean" }), decision: decision("deny") },
    ]);

    expect(metrics.total).toBe(5);
    expect(metrics.allow + metrics.review + metrics.deny).toBe(metrics.total);
    expect(metrics.allow).toBe(3);
    expect(metrics.review).toBe(1);
    expect(metrics.deny).toBe(1);

    expect(metrics.labeled).toBe(3);
    expect(metrics.unknown).toBe(2);
    expect(metrics.coverage).toBe(0.6);

    expect(metrics.badApprovals).toBe(1);
    expect(metrics.badApprovalRate).toBe(0.5);

    expect(metrics.unnecessaryReviews).toBe(0);
    expect(metrics.unnecessaryReviewRate).toBe(0);
    expect(metrics.falseRejections).toBe(1);
    expect(metrics.falseRejectionRate).toBeCloseTo(1 / 3, 10);
  });

  it("divides the bad-approval rate by matured allows only", () => {
    const metrics = computeMetrics([
      { row: row({ transactionId: "bad_allow", riskOutcome: "bad" }), decision: decision("allow") },
      { row: row({ transactionId: "unknown_allow", riskOutcome: "unknown" }), decision: decision("allow") },
      { row: row({ transactionId: "clean_allow", riskOutcome: "clean" }), decision: decision("allow") },
      { row: row({ transactionId: "clean_review", riskOutcome: "clean" }), decision: decision("review") },
    ]);

    expect(metrics.allow).toBe(3);
    expect(metrics.badApprovals).toBe(1);
    expect(metrics.badApprovalRate).toBe(0.5);
    expect(metrics.labeled).toBe(3);
    expect(metrics.unknown).toBe(1);
    expect(metrics.coverage).toBe(0.75);
  });

  it("computes review precision and catch rate over labeled rows", () => {
    const metrics = computeMetrics([
      { row: row({ transactionId: "bad_review", riskOutcome: "bad" }), decision: decision("review") },
      { row: row({ transactionId: "bad_deny", riskOutcome: "bad" }), decision: decision("deny") },
      { row: row({ transactionId: "bad_allow", riskOutcome: "bad" }), decision: decision("allow") },
      { row: row({ transactionId: "unknown_review", riskOutcome: "unknown" }), decision: decision("review") },
    ]);

    expect(metrics.reviewPrecision).toBe(1);
    expect(metrics.riskCatchRate).toBeCloseTo(2 / 3, 10);
    expect(metrics.badApprovals).toBe(1);
    expect(metrics.badApprovalRate).toBe(1);
    expect(metrics.labeled).toBe(3);
    expect(metrics.unknown).toBe(1);
  });

  it("uses the label view for label-dependent stats", () => {
    const metrics = computeMetrics([
      {
        row: row({ transactionId: "a", riskOutcome: "clean" }),
        decision: decision("allow"),
      },
      {
        row: row({ transactionId: "b", riskOutcome: "bad" }),
        decision: decision("review"),
      },
    ]);

    expect(metrics.badApprovals).toBe(0);
    expect(metrics.badApprovalRate).toBe(0);
    expect(metrics.falseRejections).toBe(0);
    expect(metrics.unnecessaryReviews).toBe(0);
    expect(metrics.reviewPrecision).toBe(1);
    expect(metrics.riskCatchRate).toBe(1);
    expect(metrics.labeled).toBe(2);
    expect(metrics.coverage).toBe(1);
  });

  it("reports zero coverage when no label has matured", () => {
    const metrics = computeMetrics([
      { row: row({ transactionId: "a", riskOutcome: "unknown" }), decision: decision("allow") },
      { row: row({ transactionId: "b", riskOutcome: "unknown" }), decision: decision("review") },
    ]);

    expect(metrics.total).toBe(2);
    expect(metrics.allow + metrics.review + metrics.deny).toBe(2);
    expect(metrics.labeled).toBe(0);
    expect(metrics.unknown).toBe(2);
    expect(metrics.coverage).toBe(0);
    expect(metrics.badApprovalRate).toBe(0);
    expect(metrics.falseRejectionRate).toBe(0);
    expect(metrics.unnecessaryReviewRate).toBe(0);
    expect(metrics.reviewPrecision).toBe(0);
    expect(metrics.riskCatchRate).toBe(0);
  });
});

describe("metricsDelta", () => {
  it("is signed candidate minus baseline for every compare metric", () => {
    const delta = metricsDelta(
      metrics({
        reviewRate: 0.62,
        badApprovalRate: 0.2,
        falseRejectionRate: 0.07,
        denyRate: 0.12,
        reviewCostCents: 78_000,
      }),
      metrics(),
    );

    expect(delta.reviewRate).toBeCloseTo(0.02, 10);
    expect(delta.badApprovalRate).toBeCloseTo(-0.05, 10);
    expect(delta.falseRejectionRate).toBeCloseTo(0.02, 10);
    expect(delta.denyRate).toBeCloseTo(0.02, 10);
    expect(delta.allowRate).toBeCloseTo(0, 10);
    expect(delta.reviewCostCents).toBe(4_000);
  });

  it("keeps equal metrics at zero", () => {
    const delta = metricsDelta(metrics(), metrics());

    expect(delta.reviewRate).toBe(0);
    expect(delta.badApprovalRate).toBe(0);
    expect(delta.falseRejectionRate).toBe(0);
    expect(delta.denyRate).toBe(0);
    expect(delta.reviewCostCents).toBe(0);
  });
});
