import { describe, expect, it } from "vitest";
import { generateOutcomeEvents, type OutcomeSourceRow } from "./outcomes";
import { defaultPolicyConfig } from "./policy";

function row(overrides: Partial<OutcomeSourceRow> = {}): OutcomeSourceRow {
  return {
    transactionId: "txn_test",
    occurredAt: new Date("2025-03-03T12:00:00.000Z"),
    employeeId: "emp_test",
    employeeName: "Test Employee",
    departmentId: "dep_test",
    departmentName: "Test",
    seniority: "IC",
    employeeCountry: "US",
    merchantId: "mer_test",
    merchantName: "Test Merchant",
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
    ...overrides,
  };
}

describe("outcome generation", () => {
  it("emits a chargeback ninety days after a review label", () => {
    const events = generateOutcomeEvents(
      [row({ expectedAction: "review", riskType: "velocity", amountCents: 4_000 })],
      defaultPolicyConfig,
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      id: "oe_txn_test",
      transactionId: "txn_test",
      source: "chargeback",
      outcome: "bad",
      riskType: "velocity",
      observedAt: new Date("2025-06-01T12:00:00.000Z"),
      amountCents: 4_000,
    });
  });

  it("emits an audit finding ninety days after a deny label", () => {
    const events = generateOutcomeEvents(
      [row({ expectedAction: "deny", riskType: "blocked_category" })],
      defaultPolicyConfig,
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      source: "audit_finding",
      outcome: "bad",
      riskType: "blocked_category",
      observedAt: new Date("2025-06-01T12:00:00.000Z"),
    });
  });

  it("emits nothing for an allow label the baseline clears", () => {
    expect(generateOutcomeEvents([row()], defaultPolicyConfig)).toHaveLength(0);
  });

  it("emits a manager override for an allow label the baseline reviews", () => {
    const events = generateOutcomeEvents([row({ hourOfDay: 23 })], defaultPolicyConfig);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      source: "manager_override",
      outcome: "clean",
      riskType: "none",
      observedAt: new Date("2025-03-04T12:00:00.000Z"),
    });
  });

  it("emits a manager override for an allow label the baseline denies", () => {
    const events = generateOutcomeEvents([row({ amountCents: 51_000 })], defaultPolicyConfig);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ source: "manager_override", outcome: "clean" });
  });

  it("regenerates identical events from the same rows", () => {
    const rows = [
      row({ transactionId: "txn_1", expectedAction: "review", riskType: "high_amount" }),
      row({ transactionId: "txn_2" }),
      row({ transactionId: "txn_3", expectedAction: "deny", riskType: "blocked_category" }),
      row({ transactionId: "txn_4", isNewMerchant: true }),
    ];
    const first = generateOutcomeEvents(rows, defaultPolicyConfig);
    const second = generateOutcomeEvents(rows, defaultPolicyConfig);
    expect(second).toEqual(first);
    expect(first.map((item) => item.transactionId)).toEqual(["txn_1", "txn_3", "txn_4"]);
  });
});
