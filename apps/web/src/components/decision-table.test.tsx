import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DecisionDrawer, DecisionTable, DrawerOutcomeFeedback, EvaluationSnapshot } from "@/components/decision-table";
import type { CompactDecisionView, EvaluationDetailView, FeatureDetailView } from "@/lib/ui-types";

/**
 * The simulator's decision surfaces (`transaction-outcomes` phase 3B).
 *
 * The compact table and the drawer render labels the service derived at read
 * time (from the outcome replica), so these are static-markup checks on that
 * wording: a decided label names its source and maturity, an open window is
 * `unknown`/matures, the risk type is shown where it carries information, and
 * the risk-engine score stays report-only. The drawer's snapshot is rendered
 * directly; the panel it lives in needs a click.
 */

const DECISION: CompactDecisionView = {
  transactionId: "txn_001619",
  occurredAt: "2025-11-01T00:48:00.000Z",
  amountCents: 48_000,
  employeeId: "emp_001",
  employeeName: "Jordan Ellis",
  departmentId: "dep_engineering",
  departmentName: "Engineering",
  merchantId: "mer_001",
  merchantName: "Northwind Software",
  merchantCategory: "software",
  merchantCountry: "US",
  approvedVendor: false,
  action: "review",
  reviewTier: "manager",
  reason: "Per-transaction cap near cap: $480 of $500",
  primary: null,
  matchedCount: 1,
  baselineAction: "allow",
  changed: true,
  isStory: true,
  riskOutcome: "clean",
  riskType: "near_cap",
  outcomeSource: "manager_override",
  labelMaturedAt: "2026-01-30T00:48:00.000Z",
  riskScore: 9,
  riskEngineVersion: "risk-engine-sim@1",
  riskScoreAsOf: "2025-11-01T00:48:00.000Z",
};

const OPEN_DECISION: CompactDecisionView = {
  ...DECISION,
  transactionId: "txn_002000",
  occurredAt: "2026-01-15T12:00:00.000Z",
  riskOutcome: "unknown",
  riskType: "none",
  outcomeSource: "pending",
  labelMaturedAt: "2026-04-15T12:00:00.000Z",
  riskScore: 22,
  isStory: false,
  changed: false,
  baselineAction: null,
};

const DETAIL_ROW: FeatureDetailView = {
  transactionId: "txn_001619",
  featureVersion: "features-v1",
  occurredAt: "2025-11-01T00:48:00.000Z",
  employeeId: "emp_001",
  employeeName: "Jordan Ellis",
  departmentId: "dep_engineering",
  departmentName: "Engineering",
  seniority: "senior",
  employeeCountry: "US",
  merchantId: "mer_001",
  merchantName: "Northwind Software",
  merchantCategory: "software",
  merchantCountry: "US",
  approvedVendor: false,
  amountCents: 48_000,
  currency: "USD",
  hourOfDay: 0,
  dayOfWeek: 6,
  isWeekend: true,
  employeeDailySpendCents: 48_000,
  employeeMonthlySpendCents: 120_000,
  departmentMonthlySpendCents: 8_400_000,
  employeeCategoryMonthlySpendCents: 48_000,
  employeeTxnCount24h: 1,
  employeeTxnCount7d: 4,
  employeeMerchantTxnCount30d: 9,
  duplicateCount48h: 0,
  amountZscore: 0.4,
  isNewMerchant: false,
  countryMismatch: false,
  riskOutcome: "bad",
  riskType: "near_cap",
  outcomeSource: "chargeback",
  labelMaturedAt: "2026-01-30T00:48:00.000Z",
  riskScore: 9,
  riskEngineVersion: "risk-engine-sim@1",
  riskScoreAsOf: "2025-11-01T00:48:00.000Z",
  isStory: true,
  createdAt: "2025-11-01T00:48:05.000Z",
};

describe("decision table", () => {
  const html = renderToStaticMarkup(
    <DecisionTable decisions={[DECISION, OPEN_DECISION]} policyVersionId="pv_baseline" />,
  );

  it("labels the column as the derived outcome", () => {
    expect(html).toContain("Derived outcome");
    expect(html).not.toContain("Observed outcome");
  });

  it("renders a decided label with its source, maturity, and risk type", () => {
    expect(html).toContain("Clean outcome");
    expect(html).toContain("manager override · matured Jan 30, 2026");
    expect(html).toContain("risk type near cap");
    expect(html).toContain("score 9 · estimate");
  });

  it("renders an open window as unknown instead of clean", () => {
    expect(html).toContain("Unknown");
    expect(html).toContain("pending · matures Apr 15, 2026");
    expect(html).toContain("score 22 · estimate");
  });

  it("keeps the compact row sufficient for the table", () => {
    expect(html).toContain("Jordan Ellis");
    expect(html).toContain("Northwind Software");
    expect(html).toContain("$480");
    expect(html).toContain("Per-transaction cap near cap: $480 of $500");
  });
});

describe("evaluation detail snapshot", () => {
  const html = renderToStaticMarkup(<EvaluationSnapshot row={DETAIL_ROW} />);

  it("shows the derived outcome fields from the evaluation response", () => {
    expect(html).toContain("Derived outcome: bad");
    expect(html).toContain("chargeback · matured Jan 30, 2026");
    expect(html).toContain("risk type near cap");
  });

  it("keeps the risk-engine score report-only", () => {
    expect(html).toContain("Risk-engine score 9/100 · estimate, not ground truth");
    expect(html).toContain("risk-engine-sim@1");
    expect(html).toContain("as of Nov 1, 2025");
  });

  it("shows the row identity next to the label view", () => {
    expect(html).toContain("Jordan Ellis · Engineering · senior");
    expect(html).toContain("Northwind Software · software · US");
  });
});

/**
 * The drawer's **Record outcome** action (`transaction-outcomes` phase 4).
 *
 * The action records an observation for the selected transaction: the id is
 * prefilled, the form is the data screen's form, and the drawer's own result —
 * the decision, its reason, its derived label, and the replayed checks — is left
 * exactly as it was. In particular the drawer never re-fetches or re-evaluates
 * when an outcome is recorded; a re-run of the simulation is what picks up the
 * new label once the outcome replica has applied it.
 */
describe("decision drawer outcome feedback", () => {
  const DETAIL: EvaluationDetailView = {
    row: DETAIL_ROW,
    decision: {
      action: "review",
      primary: null,
      matched: [],
      suppressed: [],
      evaluations: [],
      approvals: [],
      reviewTier: "manager",
      reason: "Per-transaction cap near cap: $480 of $500",
    },
    policyVersion: { id: "pv_baseline", version: 1, status: "active" },
  };

  it("offers the Record outcome action for the selected transaction", () => {
    const html = renderToStaticMarkup(
      <DecisionDrawer
        decision={DECISION}
        detail={DETAIL}
        detailLoading={false}
        detailError={null}
        onClose={() => {}}
      />,
    );

    expect(html).toContain("Outcome feedback");
    expect(html).toContain("Record outcome");
    // Closed by default: the action is offered, the form is not.
    expect(html).not.toContain('value="txn_001619"');
    expect(html).not.toContain("Observed at (UTC)");
  });

  it("prefills the selected transaction id in the same form the data screen uses", () => {
    const html = renderToStaticMarkup(
      <DecisionDrawer
        decision={DECISION}
        detail={DETAIL}
        detailLoading={false}
        detailError={null}
        onClose={() => {}}
        defaultRecordOpen
      />,
    );

    expect(html).toContain('value="txn_001619"');
    expect(html).toContain("Observed at (UTC)");
    expect(html).toContain("Risk type");
    expect(html).toContain("POST /ledger/transactions/:id/outcomes");
    // The drawer does not invent the replica state it has not read.
    expect(html).toContain("Replica state not read yet");
  });

  it("preserves the current simulation result while the outcome form is open", () => {
    const html = renderToStaticMarkup(
      <DecisionDrawer
        decision={DECISION}
        detail={DETAIL}
        detailLoading={false}
        detailError={null}
        onClose={() => {}}
        defaultRecordOpen
      />,
    );

    // The decision and its read-time label are still the ones the simulation returned.
    expect(html).toContain("Policy result");
    expect(html).toContain("Per-transaction cap near cap: $480 of $500");
    expect(html).toContain("Derived outcome");
    expect(html).toContain("manager override · matured Jan 30, 2026");
    expect(html).toContain("0 evaluated conditions");
    // The action states the result is unchanged and points at a re-run.
    expect(html).toContain("The result above is unchanged.");
    expect(html).toContain("Re-run the simulation once the outcome replica has");
    // Recording an outcome calls no evaluation, simulation, or policy endpoint.
    expect(html).not.toContain("/api/evaluate");
    expect(html).not.toContain("/api/simulate");
    expect(html).not.toContain("/api/policies");
    expect(html).not.toContain("Hypothetical result");
  });

  it("shows the replayed checks and the snapshot next to the feedback action", () => {
    const html = renderToStaticMarkup(
      <DecisionDrawer
        decision={DECISION}
        detail={DETAIL}
        detailLoading={false}
        detailError={null}
        onClose={() => {}}
      />,
    );

    expect(html).toContain("Snapshot");
    expect(html).toContain("Derived outcome: bad");
    expect(html).toContain("Risk-engine score 9/100 · estimate, not ground truth");
  });
});

describe("DrawerOutcomeFeedback", () => {
  it("opens on demand and keeps the transaction id prefilled", () => {
    const closed = renderToStaticMarkup(<DrawerOutcomeFeedback transactionId="txn_001619" />);
    expect(closed).toContain("Record outcome");
    expect(closed).not.toContain('value="txn_001619"');

    const open = renderToStaticMarkup(
      <DrawerOutcomeFeedback transactionId="txn_001619" defaultOpen />,
    );
    expect(open).toContain("Hide outcome form");
    expect(open).toContain('value="txn_001619"');
    expect(open).toContain("The result above is unchanged.");
  });
});
