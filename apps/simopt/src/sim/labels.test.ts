/**
 * Label view and response contract.
 *
 * **Temporary phase-2 behavior:** `transaction-outcomes` removed the stored
 * label columns, and the outcome-derived label view is phase 3. Until then
 * `derivedRowLabel` reports every row as `unknown`/`none`/`pending` with its
 * maturity date (`occurredAt + 90 days`), and the response builders serialize
 * whatever label view they are handed. These cases pin both halves: the
 * temporary default, and the unchanged compact/detail JSON the simulator and
 * decision drawer read.
 */

import { describe, expect, it } from "vitest";
import type { Decision } from "@spendlab/domain/evaluator";
import {
  DEFAULT_LABEL_AS_OF,
  labelMaturedAt,
  type RowLabel,
} from "@spendlab/domain/labels";
import { derivedRowLabel, labelRows } from "./labels.js";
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

/** An explicit label, as phase 3's outcome derivation will produce it. */
const badLabel: RowLabel = {
  transactionId: "txn_1",
  riskOutcome: "bad",
  riskType: "velocity",
  outcomeSource: "chargeback",
  labelMaturedAt: maturedAt,
};

const cleanLabel: RowLabel = {
  transactionId: "txn_1",
  riskOutcome: "clean",
  riskType: "none",
  outcomeSource: "assumed_clean",
  labelMaturedAt: maturedAt,
};

describe("temporary label view (phase 2)", () => {
  it("reports every row as unknown with its maturity date", () => {
    const label = derivedRowLabel(makeFeatureRow(), DEFAULT_LABEL_AS_OF);

    expect(label).toEqual({
      transactionId: "txn_1",
      riskOutcome: "unknown",
      riskType: "none",
      outcomeSource: "pending",
      labelMaturedAt: maturedAt,
    });
  });

  it("stays unknown regardless of the requested label date", () => {
    // No outcome derivation exists yet, so an earlier or later label date cannot
    // decide a label the feature rows no longer store.
    for (const labelAsOf of [
      new Date("2025-01-01T00:00:00.000Z"),
      new Date("2027-01-01T00:00:00.000Z"),
    ]) {
      expect(derivedRowLabel(makeFeatureRow(), labelAsOf).riskOutcome).toBe("unknown");
    }
  });

  it("labels every row and summarizes the coverage as zero", () => {
    const labels = labelRows(
      [
        makeFeatureRow({ transactionId: "txn_a" }),
        makeFeatureRow({ transactionId: "txn_b" }),
      ],
      DEFAULT_LABEL_AS_OF,
    );

    expect([...labels.keys()]).toEqual(["txn_a", "txn_b"]);
    expect(labels.get("txn_a")?.riskOutcome).toBe("unknown");
    expect(labels.get("txn_b")?.riskOutcome).toBe("unknown");
  });
});

describe("scored row projection", () => {
  it("uses the resolved outcome and never mutates the row", () => {
    const row = makeFeatureRow();
    const scored = toScoredRow(row, badLabel);

    expect(scored.riskOutcome).toBe("bad");
    expect(row).not.toHaveProperty("riskOutcome");
  });

  it("defaults to unknown when no label is supplied", () => {
    expect(toScoredRow(makeFeatureRow(), null).riskOutcome).toBe("unknown");
  });
});

describe("compact decision contract", () => {
  it("exposes the label view, its source, and the score provenance", () => {
    const compact = compactDecision(makeFeatureRow(), allowDecision, null, badLabel);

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

  it("falls back to an unknown pending label when the row has no label view", () => {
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
    const view = evaluationRowView(makeFeatureRow(), cleanLabel);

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
    const view = evaluationRowView(
      makeFeatureRow({ isStory: true }),
      derivedRowLabel(makeFeatureRow(), DEFAULT_LABEL_AS_OF),
    );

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
