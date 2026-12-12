/**
 * Label view and response contract.
 *
 * Labels are derived at read time from the `transaction_outcomes` replica and the
 * row's occurrence time (`src/sim/labels.ts`). These cases pin the derivation
 * (bad/clean/unknown, provenance, precedence, label date) and the unchanged
 * compact/detail JSON the simulator and the decision drawer read.
 */

import { describe, expect, it } from "vitest";
import type { Decision } from "@spendlab/domain/evaluator";
import {
  DEFAULT_LABEL_AS_OF,
  labelMaturedAt,
  type RowLabel,
} from "@spendlab/domain/labels";
import {
  deriveLabelMap,
  derivedRowLabel,
  loadLabeledRows,
  toOutcomeEvents,
} from "./labels.js";
import { compactDecision, evaluationRowView, toScoredRow } from "./view.js";
import { makeFeatureMeta, makeFeatureRow } from "../test-fixtures.js";
import type { AnalyticsReader, OutcomeRow } from "./types.js";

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

function outcome(overrides: Partial<OutcomeRow> = {}): OutcomeRow {
  return {
    outcomeId: "oe_txn_1",
    transactionId: "txn_1",
    source: "chargeback",
    outcome: "bad",
    riskType: "velocity",
    observedAt: maturedAt,
    amountCents: 1_000,
    ...overrides,
  };
}

/** An explicit label, as the derivation produces it. */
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

describe("read-time label derivation", () => {
  it("labels a bad observation at or before the label date", () => {
    const label = derivedRowLabel(makeFeatureRow(), DEFAULT_LABEL_AS_OF, [outcome()]);

    expect(label).toEqual({
      transactionId: "txn_1",
      riskOutcome: "bad",
      riskType: "velocity",
      outcomeSource: "chargeback",
      labelMaturedAt: maturedAt,
    });
  });

  it("labels a matured row with no observation as assumed clean", () => {
    expect(derivedRowLabel(makeFeatureRow(), DEFAULT_LABEL_AS_OF, [])).toEqual({
      transactionId: "txn_1",
      riskOutcome: "clean",
      riskType: "none",
      outcomeSource: "assumed_clean",
      labelMaturedAt: maturedAt,
    });
  });

  it("keeps a row inside its 90-day window unknown when nothing was observed", () => {
    const label = derivedRowLabel(
      makeFeatureRow({ occurredAt: new Date("2026-02-01T12:00:00.000Z") }),
      DEFAULT_LABEL_AS_OF,
      [],
    );

    expect(label.riskOutcome).toBe("unknown");
    expect(label.outcomeSource).toBe("pending");
    expect(label.labelMaturedAt.toISOString()).toBe("2026-05-02T12:00:00.000Z");
  });

  it("labels an early bad observation before the window closes", () => {
    // The documented behavior: a bad observation decides the row as soon as it
    // is made; the maturity gate only reports `unknown` for rows with no bad
    // observation yet.
    const label = derivedRowLabel(
      makeFeatureRow({ occurredAt: new Date("2026-02-01T12:00:00.000Z") }),
      DEFAULT_LABEL_AS_OF,
      [outcome({ observedAt: new Date("2026-02-02T12:00:00.000Z") })],
    );

    expect(label.riskOutcome).toBe("bad");
    expect(label.outcomeSource).toBe("chargeback");
  });

  it("ignores an observation made after the label date", () => {
    const late = outcome({ observedAt: new Date("2026-03-01T00:00:00.000Z") });
    expect(derivedRowLabel(makeFeatureRow(), DEFAULT_LABEL_AS_OF, [late]).riskOutcome).toBe(
      "clean",
    );
  });

  it("keeps a manager override as the clean provenance", () => {
    const label = derivedRowLabel(makeFeatureRow(), DEFAULT_LABEL_AS_OF, [
      outcome({
        source: "manager_override",
        outcome: "clean",
        riskType: "none",
        observedAt: new Date("2025-03-04T12:00:00.000Z"),
      }),
    ]);

    expect(label.riskOutcome).toBe("clean");
    expect(label.outcomeSource).toBe("manager_override");
  });

  it("maps one label per row and summarizes coverage", async () => {
    const map = deriveLabelMap(
      [
        makeFeatureRow({ transactionId: "txn_a" }),
        makeFeatureRow({ transactionId: "txn_b" }),
      ],
      // An observation for a transaction outside the read is ignored.
      [outcome({ transactionId: "txn_missing" })],
      DEFAULT_LABEL_AS_OF,
    );

    expect([...map.keys()]).toEqual(["txn_a", "txn_b"]);
    expect(map.get("txn_a")?.outcomeSource).toBe("assumed_clean");
  });

  it("drops replica rows outside the observation vocabulary", () => {
    const events = toOutcomeEvents([
      outcome({ outcomeId: "o1" }),
      outcome({ outcomeId: "o2", outcome: "pending" }),
      outcome({ outcomeId: "o3", source: "assumed_clean" }),
    ]);

    expect(events).toHaveLength(1);
    expect(events[0]?.outcome).toBe("bad");
  });
});

/** A reader over one row plus a scripted replica, for the load path. */
function makeReader(outcomes: OutcomeRow[]): AnalyticsReader {
  const rows = [makeFeatureRow({ transactionId: "txn_1" })];
  const meta = makeFeatureMeta({ rowCount: rows.length });
  return {
    configured: true,
    envVar: "CLICKHOUSE_URL",
    async getFeatureMeta() {
      return meta;
    },
    async findFeatureMeta() {
      return meta;
    },
    async loadFeatureRows() {
      return { meta, rows };
    },
    async findFeatureRow(transactionId) {
      return rows.find((row) => row.transactionId === transactionId) ?? null;
    },
    async loadOutcomeRows() {
      return outcomes;
    },
    async findOutcomeRows(transactionId) {
      return outcomes.filter((row) => row.transactionId === transactionId);
    },
    async close() {},
  };
}

describe("loadLabeledRows", () => {
  it("joins the replica to the rows at the dataset label date", async () => {
    const labeled = await loadLabeledRows(makeReader([outcome()]));

    expect(labeled.labelAsOf.toISOString()).toBe("2026-02-28T23:59:59.999Z");
    expect(labeled.labels.get("txn_1")).toMatchObject({
      riskOutcome: "bad",
      outcomeSource: "chargeback",
    });
    expect(labeled.labelSummary).toEqual({
      total: 1,
      labeled: 1,
      unknown: 0,
      coverage: 1,
    });
  });

  it("honors a requested label date instead of the dataset's", async () => {
    const labeled = await loadLabeledRows(makeReader([outcome()]), {
      labelAsOf: new Date("2025-01-01T00:00:00.000Z"),
    });

    expect(labeled.labels.get("txn_1")?.riskOutcome).toBe("unknown");
    expect(labeled.labelSummary.unknown).toBe(1);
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
