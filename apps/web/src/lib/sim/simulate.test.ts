import { describe, expect, it } from "vitest";
import type { PolicyFeatureRow } from "@prisma/client";
import type { Decision } from "@spendlab/domain/evaluator";
import { labelMaturedAt, type RowLabel } from "@spendlab/domain/labels";
import { compactDecision, evaluationRowView } from "./simulate";

const occurredAt = new Date("2025-03-03T12:00:00.000Z");

function row(overrides: Partial<PolicyFeatureRow> = {}): PolicyFeatureRow {
  return {
    transactionId: "txn_1",
    featureVersion: "features@1",
    occurredAt,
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
    riskType: "velocity",
    riskScore: 64,
    riskEngineVersion: "risk-engine-sim@1",
    riskScoreAsOf: occurredAt,
    isStory: true,
    createdAt: occurredAt,
    ...overrides,
  };
}

const decision: Decision = {
  action: "allow",
  primary: null,
  matched: [],
  suppressed: [],
  evaluations: [],
  approvals: [],
  reviewTier: null,
  reason: "within limits",
};

function label(overrides: Partial<RowLabel> = {}): RowLabel {
  return {
    transactionId: "txn_1",
    riskOutcome: "bad",
    riskType: "velocity",
    outcomeSource: "chargeback",
    labelMaturedAt: labelMaturedAt(occurredAt),
    ...overrides,
  };
}

describe("compact decision contract", () => {
  it("exposes the observed outcome, its source, and the score provenance", () => {
    const compact = compactDecision(row(), decision, null, label());

    expect(compact).toMatchObject({
      riskOutcome: "bad",
      riskType: "velocity",
      outcomeSource: "chargeback",
      labelMaturedAt: labelMaturedAt(occurredAt).toISOString(),
      riskScore: 64,
      riskEngineVersion: "risk-engine-sim@1",
      riskScoreAsOf: occurredAt.toISOString(),
    });
    expect("expectedAction" in compact).toBe(false);
  });

  it("falls back to an unknown pending label when the row has no outcome", () => {
    const compact = compactDecision(row(), decision, null, null);

    expect(compact.riskOutcome).toBe("unknown");
    expect(compact.outcomeSource).toBe("pending");
    expect(compact.riskType).toBe("none");
    expect(compact.labelMaturedAt).toBe(labelMaturedAt(occurredAt).toISOString());
  });
});

describe("evaluation row view contract", () => {
  it("omits the stored expected action and carries the label and score provenance", () => {
    const view = evaluationRowView(
      row(),
      label({ riskOutcome: "clean", riskType: "none", outcomeSource: "assumed_clean" }),
    );

    expect("expectedAction" in view).toBe(false);
    expect(view).toMatchObject({
      transactionId: "txn_1",
      occurredAt: occurredAt.toISOString(),
      riskOutcome: "clean",
      riskType: "none",
      outcomeSource: "assumed_clean",
      labelMaturedAt: labelMaturedAt(occurredAt).toISOString(),
      riskScore: 64,
      riskEngineVersion: "risk-engine-sim@1",
      riskScoreAsOf: occurredAt.toISOString(),
    });
  });

  it("keeps the row identity fields the older detail payload exposed", () => {
    const view = evaluationRowView(row(), label());

    expect(view).toMatchObject({
      featureVersion: "features@1",
      employeeId: "emp_1",
      departmentId: "dep_1",
      merchantId: "mer_1",
      isStory: true,
      createdAt: occurredAt.toISOString(),
    });
  });

  it("keeps unknown rows unknown and names the maturity date", () => {
    const view = evaluationRowView(
      row(),
      label({ riskOutcome: "unknown", riskType: "none", outcomeSource: "pending" }),
    );

    expect(view.riskOutcome).toBe("unknown");
    expect(view.outcomeSource).toBe("pending");
    expect(view.labelMaturedAt).toBe(labelMaturedAt(occurredAt).toISOString());
  });
});
