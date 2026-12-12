import { describe, expect, it } from "vitest";
import type { Metrics } from "@spendlab/domain/metrics";
import { compareMetricDeltas, formatCostDelta, formatRateDelta } from "./metrics-delta";

/**
 * The panel is a pure formatting view over two stored `Metrics` objects, so the
 * tests build those objects directly and assert the labels an operator reads.
 */

function metrics(overrides: Partial<Metrics> = {}): Metrics {
  return {
    total: 30_010,
    labeled: 30_010,
    unknown: 0,
    coverage: 1,
    allow: 10_814,
    review: 17_368,
    deny: 1_828,
    allowRate: 0.3603,
    reviewRate: 0.579,
    denyRate: 0.0609,
    badApprovals: 1_276,
    badApprovalRate: 0.118,
    badApprovalAmountCents: 39_693_700,
    reviewCostCents: 21_207_200,
    falseRejections: 15_072,
    falseRejectionRate: 0.5022,
    unnecessaryReviews: 14_988,
    unnecessaryReviewRate: 0.4994,
    reviewPrecision: 0.137,
    riskCatchRate: 0.7637,
    spendCoverage: 0.3564,
    approvedAmountCents: 165_387_600,
    totalAmountCents: 464_058_200,
    byCategory: [],
    topReasons: [],
    ...overrides,
  };
}

describe("formatRateDelta", () => {
  it("reports a positive movement in percentage points with the baseline", () => {
    const formatted = formatRateDelta(0.021, 0.579);

    expect(formatted.deltaPp).toBe(2.1);
    expect(formatted.direction).toBe("up");
    expect(formatted.label).toBe("+2.1 pp vs baseline (57.9%)");
  });

  it("reports a negative movement in percentage points with the baseline", () => {
    const formatted = formatRateDelta(-0.009, 0.118);

    expect(formatted.deltaPp).toBe(-0.9);
    expect(formatted.direction).toBe("down");
    expect(formatted.label).toBe("-0.9 pp vs baseline (11.8%)");
  });

  it("makes no change explicit and never renders negative zero", () => {
    const formatted = formatRateDelta(-1e-12, 0.5);

    expect(formatted.deltaPp).toBe(0);
    expect(formatted.direction).toBe("flat");
    expect(formatted.label).toBe("0.0 pp vs baseline (50.0%)");
  });
});

describe("formatCostDelta", () => {
  it("reports the absolute and relative increase against the baseline", () => {
    const formatted = formatCostDelta(120_000, 21_207_200);

    expect(formatted.deltaCents).toBe(120_000);
    expect(formatted.relative).toBeCloseTo(120_000 / 21_207_200, 10);
    expect(formatted.absolute).toBe("+$1,200");
    expect(formatted.relativeLabel).toBe("+0.6%");
    expect(formatted.label).toBe("+$1,200 (+0.6%) vs baseline ($212,072)");
  });

  it("reports the absolute and relative decrease against the baseline", () => {
    const formatted = formatCostDelta(-120_000, 21_207_200);

    expect(formatted.direction).toBe("down");
    expect(formatted.label).toBe("-$1,200 (-0.6%) vs baseline ($212,072)");
  });

  it("makes no change explicit", () => {
    const formatted = formatCostDelta(0, 21_207_200);

    expect(formatted.direction).toBe("flat");
    expect(formatted.relative).toBe(0);
    expect(formatted.label).toBe("$0 (0.0%) vs baseline ($212,072)");
  });

  it("omits the relative delta when the baseline cost is zero", () => {
    const formatted = formatCostDelta(120_000, 0);

    expect(formatted.relative).toBeNull();
    expect(formatted.relativeLabel).toBeNull();
    expect(formatted.label).toBe("+$1,200 vs baseline ($0)");
  });
});

describe("compareMetricDeltas", () => {
  it("builds the five compare rows with signed deltas and baseline values", () => {
    const comparison = compareMetricDeltas(
      metrics(),
      metrics({
        reviewRate: 0.6,
        badApprovalRate: 0.109,
        denyRate: 0.065,
        reviewCostCents: 21_327_200,
      }),
    );

    expect(comparison.status).toBe("ready");
    expect(comparison.missing).toEqual({ baseline: false, target: false });
    expect(comparison.rows.map((row) => row.key)).toEqual([
      "reviewRate",
      "badApprovalRate",
      "falseRejectionRate",
      "denyRate",
      "reviewCostCents",
    ]);
    expect(comparison.rows.map((row) => row.delta)).toEqual([
      "+2.1 pp vs baseline (57.9%)",
      "-0.9 pp vs baseline (11.8%)",
      "0.0 pp vs baseline (50.2%)",
      "+0.4 pp vs baseline (6.1%)",
      "+$1,200 (+0.6%) vs baseline ($212,072)",
    ]);
    expect(comparison.rows[0].baseline).toBe("57.9%");
    expect(comparison.rows[0].target).toBe("60.0%");
    expect(comparison.rows[4].baseline).toBe("$212,072");
    expect(comparison.rows[4].target).toBe("$213,272");
  });

  it("reports unchanged metrics as explicit zero deltas", () => {
    const comparison = compareMetricDeltas(metrics(), metrics());

    expect(comparison.status).toBe("ready");
    expect(comparison.rows.every((row) => row.direction === "flat")).toBe(true);
    expect(comparison.rows[0].delta).toBe("0.0 pp vs baseline (57.9%)");
    expect(comparison.rows[4].delta).toBe("$0 (0.0%) vs baseline ($212,072)");
  });

  it("reports a missing version instead of fabricating a delta", () => {
    const comparison = compareMetricDeltas(metrics(), null);

    expect(comparison.status).toBe("missing");
    expect(comparison.rows).toEqual([]);
    expect(comparison.missing).toEqual({ baseline: false, target: true });
  });

  it("reports a missing baseline version", () => {
    const comparison = compareMetricDeltas(null, metrics());

    expect(comparison.status).toBe("missing");
    expect(comparison.rows).toEqual([]);
    expect(comparison.missing).toEqual({ baseline: true, target: false });
  });

  it("reports both versions missing", () => {
    const comparison = compareMetricDeltas(null, null);

    expect(comparison.status).toBe("missing");
    expect(comparison.rows).toEqual([]);
    expect(comparison.missing).toEqual({ baseline: true, target: true });
  });

  it("marks a field absent from an older stored block instead of computing NaN", () => {
    const legacy = { ...metrics(), falseRejectionRate: undefined as unknown as number };
    const comparison = compareMetricDeltas(metrics(), legacy);

    const row = comparison.rows.find((candidate) => candidate.key === "falseRejectionRate");
    expect(row).toMatchObject({
      baseline: "50.2%",
      target: "—",
      delta: "Not stored",
      direction: "flat",
      value: null,
    });
  });
});
