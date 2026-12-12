import { describe, expect, it } from "vitest";
import { evaluateAction, evaluatePolicy } from "@spendlab/domain/evaluator";
import { computeMetrics, type ScoredRow } from "@spendlab/domain/metrics";
import { defaultPolicyConfig, type PolicyConfig } from "@spendlab/domain/policy";
import { hashConfig } from "@spendlab/domain/hash";
import {
  MIN_DATASET_ROWS,
  fastMetrics,
  optimizerScore,
  runOptimizer,
  targetValue,
  type OptimizerInput,
  type OptimizerResult,
  type OptimizerTarget,
} from "./search";

type RowOptions = {
  riskOutcome?: ScoredRow["riskOutcome"];
  riskScore?: number;
  amountCents?: number;
  isWeekend?: boolean;
  countryMismatch?: boolean;
  approvedVendor?: boolean;
};

function row(index: number, occurredAt: string, hourOfDay: number, options: RowOptions = {}): ScoredRow {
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
    merchantCountry: options.countryMismatch ? "DE" : "US",
    approvedVendor: options.approvedVendor ?? false,
    amountCents: options.amountCents ?? 1_000,
    currency: "USD",
    hourOfDay,
    dayOfWeek: 1,
    isWeekend: options.isWeekend ?? false,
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
    countryMismatch: options.countryMismatch ?? false,
    isStory: false,
    riskType: "none",
    riskScore: options.riskScore ?? 0,
    riskOutcome: options.riskOutcome ?? "clean",
  };
}

/** One block of rows on a split: same clock hour, same options. */
function block(
  count: number,
  startIndex: number,
  occurredAt: string,
  hourOfDay: number,
  options: RowOptions = {},
): ScoredRow[] {
  return Array.from({ length: count }, (_, index) =>
    row(startIndex + index, occurredAt, hourOfDay, options),
  );
}

const TRAIN_DAY = "2025-02-03T12:00:00Z";
const TRAIN_NIGHT = "2025-02-04T23:00:00Z";
const TRAIN_WEEKEND = "2025-02-08T12:00:00Z";
const VALIDATION_DAY = "2025-08-03T12:00:00Z";
const VALIDATION_NIGHT = "2025-08-04T23:00:00Z";
const VALIDATION_WEEKEND = "2025-08-09T12:00:00Z";

/** 120 matured rows: 60 train, 60 validation, half of each reviewed by the after-hours rule. */
function maturedRows(): ScoredRow[] {
  return [
    ...block(30, 0, TRAIN_DAY, 12),
    ...block(30, 30, TRAIN_NIGHT, 23),
    ...block(30, 60, VALIDATION_DAY, 12),
    ...block(30, 90, VALIDATION_NIGHT, 23),
  ];
}

/** 120 matured rows with a quarter of them labeled bad, so guardrails are non-trivial. */
function mixedRows(): ScoredRow[] {
  return [
    ...block(15, 0, TRAIN_DAY, 12, { riskOutcome: "bad" }),
    ...block(15, 15, TRAIN_DAY, 12),
    ...block(30, 30, TRAIN_NIGHT, 23),
    ...block(15, 60, VALIDATION_DAY, 12, { riskOutcome: "bad" }),
    ...block(15, 75, VALIDATION_DAY, 12),
    ...block(30, 90, VALIDATION_NIGHT, 23),
  ];
}

function immatureRows(startIndex: number, occurredAt: string, count: number): ScoredRow[] {
  return block(count, startIndex, occurredAt, 23, { riskOutcome: "unknown", riskScore: 90 });
}

/**
 * One split of the bad-approval fixture: 60 weekend clean reviews, `foreign` bad
 * rows that only the foreign-merchant rule would review, and the remaining clean
 * daytime allows. The baseline runs with `foreignMerchant: false`, so enabling the
 * rule swaps allowed bad rows for reviews without adding a false rejection.
 */
function foreignSplit(
  startIndex: number,
  day: string,
  weekend: string,
  foreign: number,
  total = 100,
): ScoredRow[] {
  return [
    ...block(60, startIndex, weekend, 12, { isWeekend: true }),
    ...block(foreign, startIndex + 60, day, 12, {
      riskOutcome: "bad",
      countryMismatch: true,
      amountCents: 40_000,
    }),
    ...block(total - 60 - foreign, startIndex + 60 + foreign, day, 12),
  ];
}

function badApprovalRows(validationForeign = 3): ScoredRow[] {
  return [
    ...foreignSplit(0, TRAIN_DAY, TRAIN_WEEKEND, 3),
    ...foreignSplit(200, VALIDATION_DAY, VALIDATION_WEEKEND, validationForeign),
  ];
}

/** The same rows with the foreign-merchant rule off, so one toggle adds the reviews. */
function foreignMerchantOff(extra: Partial<PolicyConfig> = {}): PolicyConfig {
  const config = structuredClone(defaultPolicyConfig);
  return {
    ...config,
    rules: { ...config.rules, foreignMerchant: false },
    ...extra,
  };
}

/**
 * Deny fixture: `denied` clean rows above the per-transaction cap and 40 weekend
 * clean reviews. Raising the cap turns every denial into an allow.
 */
function denyRows(): ScoredRow[] {
  return [
    ...block(40, 0, TRAIN_WEEKEND, 12, { isWeekend: true }),
    ...block(60, 40, TRAIN_DAY, 12, { amountCents: 60_000 }),
    ...block(40, 200, VALIDATION_WEEKEND, 12, { isWeekend: true }),
    ...block(60, 240, VALIDATION_DAY, 12, { amountCents: 60_000 }),
  ];
}

/**
 * Deny-cap fixture: three bad rows sit just under a $600 per-transaction cap, so
 * lowering the cap to $350 denies them. That lowers bad approvals, but it raises
 * the deny rate by 3pp — the deny cap has to stop it.
 */
function denyCapRows(): ScoredRow[] {
  const split = (startIndex: number, day: string, weekend: string): ScoredRow[] => [
    ...block(40, startIndex, weekend, 12, { isWeekend: true }),
    ...block(3, startIndex + 40, day, 12, { riskOutcome: "bad", amountCents: 40_000 }),
    ...block(57, startIndex + 43, day, 12),
  ];
  return [
    ...split(0, TRAIN_DAY, TRAIN_WEEKEND),
    ...split(200, VALIDATION_DAY, VALIDATION_WEEKEND),
  ];
}

/**
 * Measure fixture: 50 approved-vendor after-hours rows (2 bad at $400, 48 clean),
 * 2 bad daytime allows at $10, and 48 clean daytime allows. Turning the
 * approved-vendor bypass on reviews nothing, so the review cost collapses while
 * the bad-approval *rate* stays at 4% — and the bad-approval *amount* rises from
 * $20 to $820. Only the amount measure can see that.
 */
function vendorBypassRows(): ScoredRow[] {
  const split = (startIndex: number, night: string, weekend: string, day: string): ScoredRow[] => [
    ...block(2, startIndex, night, 23, {
      riskOutcome: "bad",
      approvedVendor: true,
      amountCents: 40_000,
    }),
    ...block(48, startIndex + 2, night, 23, { approvedVendor: true }),
    ...block(2, startIndex + 50, day, 12, { riskOutcome: "bad" }),
    ...block(48, startIndex + 52, day, 12),
    ...block(0, startIndex + 100, weekend, 12),
  ];
  return [
    ...split(0, TRAIN_NIGHT, TRAIN_WEEKEND, TRAIN_DAY),
    ...split(200, VALIDATION_NIGHT, VALIDATION_WEEKEND, VALIDATION_DAY),
  ];
}

/** A half-satisfied objective: the after-hours rule is only half of the reviews. */
function partialRows(): ScoredRow[] {
  const split = (startIndex: number, day: string, night: string, weekend: string): ScoredRow[] => [
    ...block(30, startIndex, weekend, 12, { isWeekend: true }),
    ...block(30, startIndex + 30, night, 23),
    ...block(40, startIndex + 60, day, 12),
  ];
  return [
    ...split(0, TRAIN_DAY, TRAIN_NIGHT, TRAIN_WEEKEND),
    ...split(200, VALIDATION_DAY, VALIDATION_NIGHT, VALIDATION_WEEKEND),
  ];
}

function dataset(rows: ScoredRow[]) {
  const labeled = rows.filter((item) => item.riskOutcome !== "unknown").length;
  return {
    featureVersion: "test",
    fingerprint: "test",
    rows: rows.length,
    asOf: "2025-12-01T00:00:00Z",
    labelAsOf: "2026-02-28T23:59:59.999Z",
    labeledRows: labeled,
    unknownRows: rows.length - labeled,
    coverage: rows.length === 0 ? 0 : labeled / rows.length,
  };
}

function input(
  rows: ScoredRow[] = maturedRows(),
  overrides: Partial<OptimizerInput> = {},
): OptimizerInput {
  return {
    baseline: structuredClone(defaultPolicyConfig),
    rows,
    selectedKnobIds: ["rules.afterHours"],
    target: "review_rate",
    badApprovalMeasure: "rate",
    targetReviewReduction: 0.5,
    minReviewReduction: 0.2,
    minObjectiveReduction: 0.1,
    maxReviewRateRelative: 0.05,
    maxBadApprovalRelative: 0.05,
    maxFalseRejectionDelta: 0.01,
    maxDenyRateDelta: 0.01,
    seed: 1337,
    maxEvaluations: 20,
    maxWallClockMs: 5_000,
    dataset: dataset(rows),
    ...overrides,
  };
}

function withoutElapsed(result: OptimizerResult) {
  return { ...result, budget: { ...result.budget, elapsedMs: 0 } };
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

  it("reports the label population used for the search", () => {
    const rows = [
      ...mixedRows(),
      ...immatureRows(200, "2025-02-05T23:00:00Z", 20),
      ...immatureRows(300, "2025-08-05T23:00:00Z", 20),
    ];
    const result = runOptimizer(input(rows));

    expect(result.dataset).toEqual({
      featureVersion: "test",
      fingerprint: "test",
      rows: 160,
      asOf: "2025-12-01T00:00:00Z",
      labelAsOf: "2026-02-28T23:59:59.999Z",
      labeledRows: 120,
      unknownRows: 40,
      coverage: 0.75,
    });
    expect(result.baseline.all.labeled).toBe(120);
    expect(result.baseline.all.unknown).toBe(0);
    expect(result.baseline.all.coverage).toBe(1);
  });

  it("excludes unknown rows from the search, splits, metrics, and flips", () => {
    const matured = mixedRows();
    const rows = [
      ...matured,
      ...immatureRows(200, "2025-02-05T23:00:00Z", 20),
      ...immatureRows(300, "2025-08-05T23:00:00Z", 20),
    ];
    const withUnknown = runOptimizer(input(rows));
    const withoutUnknown = runOptimizer(input(matured));

    expect(withUnknown.candidate.hash).toBe(withoutUnknown.candidate.hash);
    expect(withUnknown.history).toEqual(withoutUnknown.history);
    expect(withUnknown.flipped).toEqual(withoutUnknown.flipped);
    expect(withUnknown.feasibility).toEqual(withoutUnknown.feasibility);
    expect(withUnknown.candidate).toEqual(withoutUnknown.candidate);
    expect(withUnknown.baseline).toEqual(withoutUnknown.baseline);

    expect(withUnknown.baseline.all.total).toBe(120);
    expect(withUnknown.baseline.train.total + withUnknown.baseline.validation.total).toBe(120);
    expect(withUnknown.baseline.all.reviewRate).toBe(0.5);

    const maturedIds = new Set(matured.map((item) => item.transactionId));
    expect(withUnknown.flipped.sample.length).toBeGreaterThan(0);
    expect(withUnknown.flipped.sample.every((flip) => maturedIds.has(flip.transactionId))).toBe(true);
  });

  it("measures the guardrails from riskOutcome", () => {
    const rows = [
      ...block(30, 0, TRAIN_DAY, 12, { riskOutcome: "bad" }),
      ...block(30, 30, TRAIN_NIGHT, 23),
      ...block(30, 60, VALIDATION_DAY, 12, { riskOutcome: "bad" }),
      ...block(30, 90, VALIDATION_NIGHT, 23),
    ];
    const result = runOptimizer(input(rows));

    expect(result.feasibility.feasible).toBe(true);
    expect(result.candidate.all.reviewRate).toBe(0);
    expect(result.baseline.all.badApprovalRate).toBe(1);
    expect(result.baseline.all.falseRejectionRate).toBe(0.5);
    expect(result.candidate.all.badApprovals).toBe(60);
    expect(result.candidate.all.badApprovalRate).toBe(0.5);
    expect(result.candidate.all.falseRejectionRate).toBe(0);
  });

  it("throws INSUFFICIENT_LABELED_DATA when no label has matured", () => {
    const rows = Array.from({ length: 120 }, (_, index) =>
      row(index, index < 60 ? TRAIN_DAY : VALIDATION_DAY, 12, { riskOutcome: "unknown" }),
    );
    expect(() => runOptimizer(input(rows))).toThrowError("INSUFFICIENT_LABELED_DATA");
  });

  it("throws INSUFFICIENT_LABELED_DATA when the matured population is below the minimum", () => {
    const rows = [
      ...maturedRows().slice(0, MIN_DATASET_ROWS - 10),
      ...immatureRows(200, "2025-08-05T23:00:00Z", 30),
    ];
    expect(rows.length).toBeGreaterThanOrEqual(MIN_DATASET_ROWS);
    expect(() => runOptimizer(input(rows))).toThrowError("INSUFFICIENT_LABELED_DATA");
  });

  it("throws INSUFFICIENT_LABELED_DATA when a split has no matured rows", () => {
    const rows = [
      ...block(60, 0, TRAIN_DAY, 12),
      ...block(60, 60, TRAIN_NIGHT, 23),
      ...immatureRows(200, "2025-08-05T23:00:00Z", 20),
    ];
    expect(() => runOptimizer(input(rows))).toThrowError("INSUFFICIENT_LABELED_DATA");
  });

  it("keeps INSUFFICIENT_DATA for an empty dataset", () => {
    expect(() => runOptimizer(input([]))).toThrowError("INSUFFICIENT_DATA");
  });

  it("ignores the risk score in labels, decisions, guardrails, and history", () => {
    const baseline = structuredClone(defaultPolicyConfig);
    const decide = (rows: ScoredRow[]) => rows.map((item) => evaluateAction(item, baseline));

    const original = mixedRows();
    const rescored = original.map((item, index) => ({ ...item, riskScore: (index * 37) % 101 }));
    const ceiling = original.map((item) => ({ ...item, riskScore: 100 }));
    const floor = original.map((item) => ({ ...item, riskScore: 0 }));

    const reference = runOptimizer(input(original));
    expect(reference.history.length).toBeGreaterThan(0);

    expect(decide(rescored)).toEqual(decide(original));
    expect(decide(ceiling)).toEqual(decide(floor));
    expect(withoutElapsed(runOptimizer(input(rescored)))).toEqual(withoutElapsed(reference));
    expect(withoutElapsed(runOptimizer(input(ceiling)))).toEqual(withoutElapsed(reference));
    expect(withoutElapsed(runOptimizer(input(floor)))).toEqual(withoutElapsed(reference));
  });
});

describe("optimizer fast metrics", () => {
  it("reports the bad-approval amount and review cost the full metrics report", () => {
    const rows = mixedRows();
    const config = structuredClone(defaultPolicyConfig);
    const fast = fastMetrics(config, rows);
    const full = computeMetrics(
      rows.map((item) => ({ row: item, decision: evaluatePolicy(item, config) })),
    );

    expect(fast.badApprovals).toBe(full.badApprovals);
    expect(fast.badApprovalRate).toBe(full.badApprovalRate);
    expect(fast.badApprovalAmountCents).toBe(full.badApprovalAmountCents);
    expect(fast.reviewCostCents).toBe(full.reviewCostCents);
    expect(fast.reviewRate).toBe(full.reviewRate);
    expect(fast.denyRate).toBe(full.denyRate);
    expect(fast.falseRejectionRate).toBe(full.falseRejectionRate);

    // 30 after-hours reviews per split at $12; 15 bad allows of $10 per split.
    expect(fast.reviewCostCents).toBe(60 * 1_200);
    expect(fast.badApprovalAmountCents).toBe(30 * 1_000);
  });

  it("charges denials at $2 so the review-cost target sees both queues", () => {
    const rows = denyRows();
    const fast = fastMetrics(structuredClone(defaultPolicyConfig), rows);
    expect(fast.review).toBe(80);
    expect(fast.deny).toBe(120);
    expect(fast.reviewCostCents).toBe(80 * 1_200 + 120 * 200);
  });
});

describe("optimizer target", () => {
  it("defaults to manual approvals and a review score", () => {
    const result = runOptimizer(input());
    expect(result.target).toBe("review_rate");
    expect(result.badApprovalMeasure).toBe("rate");
    expect(result.targetMetrics.train).toEqual({
      baseline: 0.5,
      candidate: 0,
      reduction: 1,
    });
    expect(result.targetMetrics.all.candidate).toBe(0);
    expect(result.score.candidate).toBe(0);
    expect(result.feasibility.violations).toEqual([]);
    expect(result.feasibility.minTargetReduction).toBe(0.2);
  });

  it("keeps the review-rate score the review mode always reported", () => {
    const result = runOptimizer(input());
    expect(result.score).toEqual({
      baseline: 100,
      candidate: (result.candidate.all.reviewRate / result.baseline.all.reviewRate) * 100,
    });
    // Manual approvals is the same metric as the review rate, so the target view agrees.
    expect(result.targetMetrics.all).toEqual({
      baseline: result.baseline.all.reviewRate,
      candidate: result.candidate.all.reviewRate,
      reduction: 1,
    });
  });

  it("minimizes bad approvals by rate", () => {
    const rows = badApprovalRows();
    const result = runOptimizer(
      input(rows, {
        baseline: foreignMerchantOff(),
        selectedKnobIds: ["rules.foreignMerchant"],
        target: "bad_approvals",
        badApprovalMeasure: "rate",
      }),
    );

    expect(result.feasibility.feasible).toBe(true);
    expect(result.feasibility.violations).toEqual([]);
    expect(result.feasibility.minTargetReduction).toBe(0.1);
    expect(result.target).toBe("bad_approvals");
    expect(result.badApprovalMeasure).toBe("rate");
    expect(result.baseline.all.badApprovalRate).toBe(0.075);
    expect(result.candidate.all.badApprovalRate).toBe(0);
    expect(result.targetMetrics.train).toEqual({ baseline: 0.075, candidate: 0, reduction: 1 });
    expect(result.targetMetrics.validation.reduction).toBe(1);
    expect(result.score.candidate).toBe(0);
    expect(result.policyDiffs).toEqual([
      expect.objectContaining({ path: "rules.foreignMerchant", before: false, after: true }),
    ]);
  });

  it("minimizes bad approvals by amount", () => {
    const rows = badApprovalRows();
    const result = runOptimizer(
      input(rows, {
        baseline: foreignMerchantOff(),
        selectedKnobIds: ["rules.foreignMerchant"],
        target: "bad_approvals",
        badApprovalMeasure: "amount",
      }),
    );

    expect(result.feasibility.feasible).toBe(true);
    expect(result.badApprovalMeasure).toBe("amount");
    expect(result.baseline.train.badApprovalAmountCents).toBe(120_000);
    expect(result.baseline.all.badApprovalAmountCents).toBe(240_000);
    expect(result.candidate.all.badApprovalAmountCents).toBe(0);
    expect(result.targetMetrics.train).toEqual({
      baseline: 120_000,
      candidate: 0,
      reduction: 1,
    });
    expect(result.targetMetrics.all.candidate).toBe(0);
    expect(result.score.candidate).toBe(0);
    // The rate and amount runs reach the same candidate here; the reported
    // measure, target values, and score basis are what differ.
    expect(result.feasibility.trainBadApprovalRelative).toBe(-1);
  });

  it("minimizes the deny rate", () => {
    const rows = denyRows();
    const result = runOptimizer(
      input(rows, {
        selectedKnobIds: ["limits.perTransactionCents"],
        target: "deny_rate",
      }),
    );

    expect(result.target).toBe("deny_rate");
    expect(result.feasibility.feasible).toBe(true);
    expect(result.baseline.all.denyRate).toBe(0.6);
    expect(result.candidate.all.denyRate).toBe(0);
    expect(result.targetMetrics.all).toEqual({ baseline: 0.6, candidate: 0, reduction: 1 });
    expect(result.feasibility.minTargetReduction).toBe(0.1);
    expect(result.candidate.all.reviewRate).toBe(result.baseline.all.reviewRate);
    expect(result.policyDiffs).toEqual([
      expect.objectContaining({ path: "limits.perTransactionCents", before: 50_000 }),
    ]);
  });

  it("minimizes the review cost", () => {
    const result = runOptimizer(input(maturedRows(), { target: "review_cost" }));

    expect(result.target).toBe("review_cost");
    expect(result.feasibility.feasible).toBe(true);
    expect(result.baseline.all.reviewCostCents).toBe(60 * 1_200);
    expect(result.candidate.all.reviewCostCents).toBe(0);
    expect(result.targetMetrics.all).toEqual({
      baseline: 60 * 1_200,
      candidate: 0,
      reduction: 1,
    });
    expect(result.score.candidate).toBe(0);
  });

  it("accepts a review-rate increase within the manual cap for a non-review target", () => {
    // The foreign marerrant toggle adds 3 reviews out of 100 (+5% relative review
    // rate, exactly the cap) and removes every bad approval.
    const rows = badApprovalRows();
    const withinCap = runOptimizer(
      input(rows, {
        baseline: foreignMerchantOff(),
        selectedKnobIds: ["rules.foreignMerchant"],
        target: "bad_approvals",
      }),
    );
    const blocked = runOptimizer(
      input(rows, {
        baseline: foreignMerchantOff(),
        selectedKnobIds: ["rules.foreignMerchant"],
        target: "bad_approvals",
        maxReviewRateRelative: 0,
      }),
    );

    expect(withinCap.feasibility.trainReviewRateRelative).toBeCloseTo(0.05, 10);
    expect(withinCap.feasibility.feasible).toBe(true);
    expect(withinCap.policyDiffs).toHaveLength(1);

    expect(blocked.candidate.hash).toBe(hashConfig(foreignMerchantOff()));
    expect(blocked.policyDiffs).toEqual([]);
    expect(blocked.warnings).toContain("BASELINE_RETURNED");
    expect(blocked.feasibility.feasible).toBe(false);
  });

  it("is deterministic for every target", () => {
    const cases: { rows: ScoredRow[]; overrides: Partial<OptimizerInput> }[] = [
      { rows: maturedRows(), overrides: { target: "review_rate" } },
      {
        rows: badApprovalRows(),
        overrides: {
          baseline: foreignMerchantOff(),
          selectedKnobIds: ["rules.foreignMerchant"],
          target: "bad_approvals",
        },
      },
      {
        rows: badApprovalRows(),
        overrides: {
          baseline: foreignMerchantOff(),
          selectedKnobIds: ["rules.foreignMerchant"],
          target: "bad_approvals",
          badApprovalMeasure: "amount",
        },
      },
      {
        rows: denyRows(),
        overrides: { selectedKnobIds: ["limits.perTransactionCents"], target: "deny_rate" },
      },
      { rows: maturedRows(), overrides: { target: "review_cost" } },
    ];

    for (const { rows, overrides } of cases) {
      const first = runOptimizer(input(rows, overrides));
      const second = runOptimizer(input(rows, overrides));
      expect(second.candidate.hash).toBe(first.candidate.hash);
      expect(second.history).toEqual(first.history);
      expect(second.targetMetrics).toEqual(first.targetMetrics);
      expect(second.score).toEqual(first.score);
      expect(withoutElapsed(second)).toEqual(withoutElapsed(first));
    }
  });
});

describe("optimizer caps", () => {
  it("blocks a candidate that breaks the manual-approval cap on validation", () => {
    // 3 foreign bad rows on train (+5% relative reviews) but 10 on validation
    // (+16.7%): the candidate is accepted on train and infeasible on validation.
    const rows = badApprovalRows(10);
    const result = runOptimizer(
      input(rows, {
        baseline: foreignMerchantOff(),
        selectedKnobIds: ["rules.foreignMerchant"],
        target: "bad_approvals",
      }),
    );

    expect(result.candidate.hash).not.toBe(hashConfig(foreignMerchantOff()));
    expect(result.feasibility.feasible).toBe(false);
    expect(result.feasibility.violations).toContain("VALIDATION_REVIEW_RATE");
    expect(result.feasibility.violations).not.toContain("TRAIN_REVIEW_RATE");
    expect(result.feasibility.validationReviewRateRelative).toBeGreaterThan(0.05);
    expect(result.feasibility.trainReviewRateRelative).toBeCloseTo(0.05, 10);
    expect(result.warnings).toContain("NO_FEASIBLE_CANDIDATE");
  });

  it("checks the bad-approval cap on the selected measure, not the rate", () => {
    // The bypass leaves the bad-approval rate at 4% and raises the amount from
    // $20 to $820. The rate cap passes; the amount cap must block the candidate.
    const rows = vendorBypassRows();
    const baseline = foreignMerchantOff({ exceptions: { approvedVendorBypass: false } });
    const shared = {
      baseline,
      rows,
      selectedKnobIds: ["exceptions.approvedVendorBypass"],
      target: "review_cost" as OptimizerTarget,
    };

    const byRate = runOptimizer(input(rows, { ...shared, badApprovalMeasure: "rate" }));
    const byAmount = runOptimizer(input(rows, { ...shared, badApprovalMeasure: "amount" }));

    expect(byRate.baseline.all.badApprovalRate).toBe(0.04);
    expect(byRate.candidate.all.badApprovalRate).toBe(0.04);
    expect(byRate.feasibility.feasible).toBe(true);
    expect(byRate.policyDiffs).toHaveLength(1);

    expect(byAmount.baseline.train.badApprovalAmountCents).toBe(2_000);
    expect(byAmount.baseline.all.badApprovalAmountCents).toBe(4_000);
    expect(byAmount.candidate.hash).toBe(hashConfig(baseline));
    expect(byAmount.policyDiffs).toEqual([]);
    expect(byAmount.warnings).toContain("BASELINE_RETURNED");
    expect(byAmount.feasibility.feasible).toBe(false);
  });

  it("blocks a candidate that breaks the deny-rate cap", () => {
    // Denying the three bad rows would remove every bad approval; it raises the
    // deny rate by 3pp, which the +1pp cap forbids.
    const rows = denyCapRows();
    const baseline = structuredClone(defaultPolicyConfig);
    baseline.limits.perTransactionCents = 60_000;
    const shared = {
      rows,
      baseline,
      selectedKnobIds: ["limits.perTransactionCents"],
      target: "bad_approvals" as OptimizerTarget,
    };

    const capped = runOptimizer(input(rows, shared));
    const relaxed = runOptimizer(input(rows, { ...shared, maxDenyRateDelta: 0.05 }));

    expect(capped.candidate.hash).toBe(hashConfig(baseline));
    expect(capped.policyDiffs).toEqual([]);
    expect(capped.warnings).toContain("BASELINE_RETURNED");
    expect(capped.feasibility.feasible).toBe(false);

    expect(relaxed.candidate.hash).not.toBe(hashConfig(baseline));
    expect(relaxed.feasibility.feasible).toBe(true);
    expect(relaxed.feasibility.trainDenyRateDelta).toBeCloseTo(0.03, 10);
    expect(relaxed.candidate.all.badApprovalRate).toBe(0);
  });

  it("uses minObjectiveReduction for a non-review target and reports infeasibility", () => {
    // Disabling after-hours halves the review cost (0.5 reduction), which misses a
    // 0.6 minimum: the candidate is still returned, with NO_FEASIBLE_CANDIDATE.
    const rows = partialRows();
    const infeasible = runOptimizer(
      input(rows, { target: "review_cost", minObjectiveReduction: 0.6 }),
    );
    const feasible = runOptimizer(input(rows, { target: "review_cost" }));

    expect(infeasible.feasibility.minTargetReduction).toBe(0.6);
    expect(infeasible.feasibility.trainTargetReduction).toBeCloseTo(0.5, 10);
    expect(infeasible.feasibility.feasible).toBe(false);
    expect(infeasible.feasibility.violations).toEqual(
      expect.arrayContaining(["TRAIN_TARGET_REDUCTION", "VALIDATION_TARGET_REDUCTION"]),
    );
    expect(infeasible.warnings).toEqual(
      expect.arrayContaining(["NO_FEASIBLE_CANDIDATE", "INSUFFICIENT_TARGET_REDUCTION"]),
    );
    expect(infeasible.policyDiffs).toHaveLength(1);

    expect(feasible.feasibility.minTargetReduction).toBe(0.1);
    expect(feasible.feasibility.feasible).toBe(true);
    expect(feasible.feasibility.violations).toEqual([]);
  });

  it("keeps minReviewReduction for the review target and ignores minObjectiveReduction", () => {
    const result = runOptimizer(input(maturedRows(), { minObjectiveReduction: 0.9 }));
    expect(result.target).toBe("review_rate");
    expect(result.feasibility.minTargetReduction).toBe(0.2);
    expect(result.feasibility.feasible).toBe(true);
    expect(result.feasibility.violations).toEqual([]);
  });

  it("reports targetReviewReduction without using it as a feasibility rule", () => {
    const result = runOptimizer(input(maturedRows(), { targetReviewReduction: 0.9 }));
    expect(result.targetReviewReduction).toBe(0.9);
    expect(result.feasibility.feasible).toBe(true);
    expect(result.feasibility.trainReviewReduction).toBe(1);
  });

  it("echoes the caps and the target it ran", () => {
    const result = runOptimizer(
      input(maturedRows(), {
        target: "review_cost",
        badApprovalMeasure: "amount",
        maxReviewRateRelative: 0.02,
        maxBadApprovalRelative: 0.03,
        maxFalseRejectionDelta: 0.004,
        maxDenyRateDelta: 0.005,
        minObjectiveReduction: 0.15,
      }),
    );

    expect(result).toMatchObject({
      target: "review_cost",
      badApprovalMeasure: "amount",
      maxReviewRateRelative: 0.02,
      maxBadApprovalRelative: 0.03,
      maxFalseRejectionDelta: 0.004,
      maxDenyRateDelta: 0.005,
      minObjectiveReduction: 0.15,
      minReviewReduction: 0.2,
    });
  });
});

describe("optimizer target values and score", () => {
  const values = {
    reviewRate: 0.2,
    denyRate: 0.05,
    badApprovalRate: 0.08,
    badApprovalAmountCents: 120_000,
    reviewCostCents: 84_000,
    falseRejectionRate: 0.02,
  };

  it("reads the selected target from one metrics object", () => {
    expect(targetValue(values, "review_rate", "rate")).toBe(0.2);
    expect(targetValue(values, "bad_approvals", "rate")).toBe(0.08);
    expect(targetValue(values, "bad_approvals", "amount")).toBe(120_000);
    expect(targetValue(values, "deny_rate", "amount")).toBe(0.05);
    expect(targetValue(values, "review_cost", "rate")).toBe(84_000);
  });

  it("normalizes the score to the baseline target", () => {
    expect(optimizerScore("review_rate", 0.5, 0.25)).toBe(50);
    expect(optimizerScore("review_cost", 84_000, 42_000)).toBe(50);
    expect(optimizerScore("bad_approvals", 120_000, 60_000)).toBe(50);
  });

  it("scores a zero baseline explicitly", () => {
    // Review mode keeps the score it always reported for a zero baseline.
    expect(optimizerScore("review_rate", 0, 0)).toBe(100);
    expect(optimizerScore("review_rate", 0, 0.1)).toBe(100);
    // The other targets only reach 100 when the candidate matches the zero baseline.
    expect(optimizerScore("bad_approvals", 0, 0)).toBe(100);
    expect(optimizerScore("review_cost", 0, 0)).toBe(100);
    expect(optimizerScore("deny_rate", 0, 0.01)).toBe(0);
    expect(optimizerScore("bad_approvals", 0, 1_000)).toBe(0);
  });

  it("scores 100 when a zero deny-rate baseline cannot be improved", () => {
    const rows = maturedRows();
    const result = runOptimizer(input(rows, { target: "deny_rate" }));
    expect(result.targetMetrics.all.baseline).toBe(0);
    expect(result.targetMetrics.all.candidate).toBe(0);
    expect(result.score.candidate).toBe(100);
    expect(result.warnings).toContain("BASELINE_RETURNED");
  });
});
