/**
 * Label derivation and response view contract.
 *
 * The split removed `OutcomeEvent`; these cases pin the replacement — the stored
 * feature-row label fields plus the 90-day maturity gate — against the behavior
 * the pre-split `deriveLabels` produced, and pin the compact/detail JSON the
 * simulator and decision drawer read.
 */

import { describe, expect, it } from "vitest";
import type { Decision } from "@spendlab/domain/evaluator";
import { DEFAULT_LABEL_AS_OF, labelMaturedAt } from "@spendlab/domain/labels";
import { labelRows, storedRowLabel } from "./labels.js";
import { compactDecision, evaluationRowView, toScoredRow } from "./view.js";
import { makeFeatureRow } from "../test-fixtures.js";

const occurredAt = new Date("2025-03-03T12:00:00.000Z");
const maturedAt = labelMaturedAt(occurredAt);

const allowDecision: Decision = {
  action: "allow",
  primary: null,
  matched: [],
  suppressed: [],
  evaluations: [],
  approvals: [],
  reviewTier: null,
  reason: "Within policy",
};

describe("stored label view", () => {
  it("uses the stored outcome once the label has matured at the requested date", () => {
    const label = storedRowLabel(
      makeFeatureRow({ riskOutcome: "bad", riskType: "velocity", outcomeSource: "chargeback" }),
      DEFAULT_LABEL_AS_OF,
    );

    expect(label).toMatchObject({
      transactionId: "txn_1",
      riskOutcome: "bad",
      riskType: "velocity",
      outcomeSource: "chargeback",
      labelMaturedAt: maturedAt,
    });
  });

  it("treats an immature row as unknown even when a stored outcome exists", () => {
    const label = storedRowLabel(
      makeFeatureRow({ riskOutcome: "bad", riskType: "velocity", outcomeSource: "chargeback" }),
      new Date(occurredAt.getTime() + 1_000),
    );

    expect(label.riskOutcome).toBe("unknown");
    expect(label.riskType).toBe("none");
    expect(label.outcomeSource).toBe("pending");
    expect(label.labelMaturedAt).toEqual(maturedAt);
  });

  it("derives maturity from occurredAt when the payload carried none", () => {
    const atMaturity = new Date(maturedAt.getTime());
    expect(
      storedRowLabel(makeFeatureRow({ labelMaturedAt: null }), atMaturity).riskOutcome,
    ).toBe("clean");
    expect(
      storedRowLabel(makeFeatureRow({ labelMaturedAt: null }), new Date(atMaturity.getTime() - 1))
        .riskOutcome,
    ).toBe("unknown");
  });

  it("normalizes an unexpected stored vocabulary instead of leaking it", () => {
    const label = storedRowLabel(
      makeFeatureRow({ riskOutcome: "mystery", riskType: "x", outcomeSource: "mystery" }),
      DEFAULT_LABEL_AS_OF,
    );

    expect(label.riskOutcome).toBe("unknown");
    expect(label.outcomeSource).toBe("pending");
  });

  it("labels every row and summarizes the coverage", () => {
    const labels = labelRows(
      [
        makeFeatureRow({ transactionId: "txn_a" }),
        makeFeatureRow({
          transactionId: "txn_b",
          riskOutcome: "unknown",
          labelMaturedAt: new Date("2027-01-01T00:00:00.000Z"),
        }),
      ],
      DEFAULT_LABEL_AS_OF,
    );

    expect([...labels.keys()]).toEqual(["txn_a", "txn_b"]);
    expect(labels.get("txn_a")?.riskOutcome).toBe("clean");
    expect(labels.get("txn_b")?.riskOutcome).toBe("unknown");
  });
});

describe("scored row projection", () => {
  it("uses the resolved outcome and never mutates the row", () => {
    const row = makeFeatureRow({ riskOutcome: "clean" });
    const scored = toScoredRow(
      row,
      storedRowLabel(
        makeFeatureRow({ riskOutcome: "bad", riskType: "velocity", outcomeSource: "chargeback" }),
        DEFAULT_LABEL_AS_OF,
      ),
    );

    expect(scored.riskOutcome).toBe("bad");
    expect(scored.riskType).toBe("none");
    expect(row.riskOutcome).toBe("clean");
  });

  it("defaults to unknown when no label is supplied", () => {
    expect(toScoredRow(makeFeatureRow(), null).riskOutcome).toBe("unknown");
  });
});

describe("compact decision contract", () => {
  it("exposes the observed outcome, its source, and the score provenance", () => {
    const compact = compactDecision(
      makeFeatureRow(),
      allowDecision,
      null,
      storedRowLabel(
        makeFeatureRow({ riskOutcome: "bad", riskType: "velocity", outcomeSource: "chargeback" }),
        DEFAULT_LABEL_AS_OF,
      ),
    );

    expect(compact).toMatchObject({
      riskOutcome: "bad",
      riskType: "velocity",
      outcomeSource: "chargeback",
      labelMaturedAt: maturedAt.toISOString(),
      riskScore: 64,
      riskEngineVersion: "risk-engine-sim@1",
      riskScoreAsOf: occurredAt.toISOString(),
    });
    expect("expectedAction" in compact).toBe(false);
  });

  it("falls back to an unknown pending label when the row has no outcome", () => {
    const compact = compactDecision(makeFeatureRow(), allowDecision, null, null);

    expect(compact.riskOutcome).toBe("unknown");
    expect(compact.outcomeSource).toBe("pending");
    expect(compact.riskType).toBe("none");
    expect(compact.labelMaturedAt).toBe(maturedAt.toISOString());
  });

  it("reports an absent score as zero, the report-only no-signal value", () => {
    const compact = compactDecision(
      makeFeatureRow({ riskScore: null, riskEngineVersion: null, riskScoreAsOf: null }),
      allowDecision,
      null,
      null,
    );

    expect(compact.riskScore).toBe(0);
    expect(compact.riskEngineVersion).toBeNull();
    expect(compact.riskScoreAsOf).toBeNull();
  });

  it("carries the baseline comparison fields", () => {
    const review: Decision = { ...allowDecision, action: "review", reviewTier: "finance" };
    const compact = compactDecision(makeFeatureRow(), review, allowDecision, null);

    expect(compact.baselineAction).toBe("allow");
    expect(compact.changed).toBe(true);
    expect(compact.reviewTier).toBe("finance");
  });
});

describe("evaluation row view contract", () => {
  it("omits the stored expected action and carries the label and score provenance", () => {
    const view = evaluationRowView(
      makeFeatureRow(),
      storedRowLabel(
        makeFeatureRow({
          riskOutcome: "clean",
          riskType: "none",
          outcomeSource: "assumed_clean",
        }),
        DEFAULT_LABEL_AS_OF,
      ),
    );

    expect("expectedAction" in view).toBe(false);
    expect(view).toMatchObject({
      transactionId: "txn_1",
      occurredAt: occurredAt.toISOString(),
      riskOutcome: "clean",
      riskType: "none",
      outcomeSource: "assumed_clean",
      labelMaturedAt: maturedAt.toISOString(),
      riskScore: 64,
      riskEngineVersion: "risk-engine-sim@1",
      riskScoreAsOf: occurredAt.toISOString(),
      createdAt: occurredAt.toISOString(),
    });
  });

  it("keeps the row identity and feature fields the detail payload exposed", () => {
    const view = evaluationRowView(makeFeatureRow({ isStory: true }), storedRowLabel(makeFeatureRow(), DEFAULT_LABEL_AS_OF));

    expect(view).toMatchObject({
      featureVersion: "features-v1",
      employeeId: "emp_1",
      employeeName: "Employee",
      departmentName: "Dept",
      merchantName: "Merchant",
      merchantCategory: "software",
      amountCents: 1_000,
      currency: "USD",
      approvedVendor: false,
      isStory: true,
      employeeTxnCount24h: 0,
      amountZscore: 0,
    });
  });
});
