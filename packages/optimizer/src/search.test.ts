import { describe, expect, it } from "vitest";
import { evaluateAction } from "@spendlab/domain/evaluator";
import type { ScoredRow } from "@spendlab/domain/metrics";
import { defaultPolicyConfig } from "@spendlab/domain/policy";
import {
  MIN_DATASET_ROWS,
  runOptimizer,
  type OptimizerInput,
  type OptimizerResult,
} from "./search";

type RowOptions = {
  riskOutcome?: ScoredRow["riskOutcome"];
  riskScore?: number;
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
    riskType: "none",
    riskScore: options.riskScore ?? 0,
    riskOutcome: options.riskOutcome ?? "clean",
  };
}

/** 120 matured rows: 60 train, 60 validation, half of each reviewed by the after-hours rule. */
function maturedRows(): ScoredRow[] {
  return [
    ...Array.from({ length: 30 }, (_, index) => row(index, "2025-02-03T12:00:00Z", 12)),
    ...Array.from({ length: 30 }, (_, index) => row(index + 30, "2025-02-04T23:00:00Z", 23)),
    ...Array.from({ length: 30 }, (_, index) => row(index + 60, "2025-08-03T12:00:00Z", 12)),
    ...Array.from({ length: 30 }, (_, index) => row(index + 90, "2025-08-04T23:00:00Z", 23)),
  ];
}

/** 120 matured rows with a quarter of them labeled bad, so guardrails are non-trivial. */
function mixedRows(): ScoredRow[] {
  return [
    ...Array.from({ length: 15 }, (_, index) =>
      row(index, "2025-02-03T12:00:00Z", 12, { riskOutcome: "bad" }),
    ),
    ...Array.from({ length: 15 }, (_, index) =>
      row(index + 15, "2025-02-03T12:00:00Z", 12, { riskOutcome: "clean" }),
    ),
    ...Array.from({ length: 30 }, (_, index) =>
      row(index + 30, "2025-02-04T23:00:00Z", 23, { riskOutcome: "clean" }),
    ),
    ...Array.from({ length: 15 }, (_, index) =>
      row(index + 60, "2025-08-03T12:00:00Z", 12, { riskOutcome: "bad" }),
    ),
    ...Array.from({ length: 15 }, (_, index) =>
      row(index + 75, "2025-08-03T12:00:00Z", 12, { riskOutcome: "clean" }),
    ),
    ...Array.from({ length: 30 }, (_, index) =>
      row(index + 90, "2025-08-04T23:00:00Z", 23, { riskOutcome: "clean" }),
    ),
  ];
}

function immatureRows(startIndex: number, occurredAt: string, count: number): ScoredRow[] {
  return Array.from({ length: count }, (_, index) =>
    row(startIndex + index, occurredAt, 23, { riskOutcome: "unknown", riskScore: 90 }),
  );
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

function input(rows: ScoredRow[] = maturedRows()): OptimizerInput {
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
    dataset: dataset(rows),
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
      ...Array.from({ length: 30 }, (_, index) =>
        row(index, "2025-02-03T12:00:00Z", 12, { riskOutcome: "bad" }),
      ),
      ...Array.from({ length: 30 }, (_, index) =>
        row(index + 30, "2025-02-04T23:00:00Z", 23, { riskOutcome: "clean" }),
      ),
      ...Array.from({ length: 30 }, (_, index) =>
        row(index + 60, "2025-08-03T12:00:00Z", 12, { riskOutcome: "bad" }),
      ),
      ...Array.from({ length: 30 }, (_, index) =>
        row(index + 90, "2025-08-04T23:00:00Z", 23, { riskOutcome: "clean" }),
      ),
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
      row(index, index < 60 ? "2025-02-03T12:00:00Z" : "2025-08-03T12:00:00Z", 12, {
        riskOutcome: "unknown",
      }),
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
      ...Array.from({ length: 60 }, (_, index) => row(index, "2025-02-03T12:00:00Z", 12)),
      ...Array.from({ length: 60 }, (_, index) => row(index + 60, "2025-02-04T23:00:00Z", 23)),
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
