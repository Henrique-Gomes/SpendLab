/**
 * Plain-object fixtures for the simopt API tests.
 *
 * The route tests inject fake stores, so they never touch a generated Prisma
 * client or a database; these builders keep the row/version shapes in one place
 * and close to `prisma/analytics/schema.prisma` and `prisma/control/schema.prisma`.
 * Not imported by any service module, so it never reaches the runtime bundle.
 */

import { labelMaturedAt } from "@spendlab/domain/labels";
import type { ActivePolicySummary, PolicyVersionRecord } from "./policies/types.js";
import type { FeatureMetaRow, FeatureRow } from "./sim/types.js";

export const OCCURRED_AT = new Date("2025-03-03T12:00:00.000Z");

/** One analytics feature row with the seeded label shape. */
export function makeFeatureRow(overrides: Partial<FeatureRow> = {}): FeatureRow {
  const occurredAt = overrides.occurredAt ?? OCCURRED_AT;
  return {
    transactionId: "txn_1",
    featureVersion: "features-v1",
    occurredAt,
    amountCents: 1_000,
    currency: "USD",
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
    riskOutcome: "clean",
    riskType: "none",
    outcomeSource: "assumed_clean",
    labelMaturedAt: labelMaturedAt(occurredAt),
    riskScore: 64,
    riskEngineVersion: "risk-engine-sim@1",
    riskScoreAsOf: occurredAt,
    createdAt: occurredAt,
    ...overrides,
  };
}

/** The analytics dataset identity the routes and the seed read. */
export function makeFeatureMeta(overrides: Partial<FeatureMetaRow> = {}): FeatureMetaRow {
  return {
    featureVersion: "features-v1",
    fingerprint: "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb",
    rowCount: 1,
    lastTransactionAt: OCCURRED_AT,
    labelAsOf: new Date("2026-02-28T23:59:59.999Z"),
    ...overrides,
  };
}

/** One control-store version row. */
export function makePolicyVersion(
  overrides: Partial<PolicyVersionRecord> = {},
): PolicyVersionRecord {
  return {
    id: "pv_baseline",
    policyId: "pol_corp_spend",
    version: 1,
    config: {},
    configHash: "hash-v1",
    status: "active",
    metrics: { reviewRate: 0.579 },
    note: "Seeded baseline",
    createdAt: OCCURRED_AT,
    ...overrides,
  };
}

/** The data summary's active-policy block. */
export function makeActivePolicy(
  overrides: Partial<ActivePolicySummary> = {},
): ActivePolicySummary {
  return {
    id: "pol_corp_spend",
    name: "Corporate spend policy",
    activeVersion: {
      id: "pv_baseline",
      version: 1,
      status: "active",
      metrics: { reviewRate: 0.579 },
      configHash: "hash-v1",
    },
    ...overrides,
  };
}
