/**
 * Map a validated `TransactionCreated` v1 event to one `PolicyFeatureRow`.
 *
 * This module owns the part of the feature row that the payload alone decides:
 * identity, occurrence time, amount and currency, employee/department and
 * merchant attributes, the story flag, the derived label fields, the report-only
 * risk-engine fields, and the simple time features (`hourOfDay`, `dayOfWeek`,
 * `isWeekend`) derived from `occurredAt` in UTC.
 *
 * It does **not** own the computed features yet. Task 4.4 implements the feature
 * pipeline (spend aggregates, velocity counts, duplicate detection, z-score,
 * new merchant) by recomputing them from the persisted analytics rows plus the
 * ordered micro-batch, and that task owns parity with the reference output.
 * Until then this module writes explicit, deterministic placeholders — see
 * `buildFeatureRow` — so no analytics value is ever invented that a reader could
 * mistake for a parity-correct number.
 *
 * The row shape mirrors `prisma/analytics/schema.prisma` exactly; the store
 * binds it to the generated Prisma types with `satisfies`, so a schema change
 * fails the type check instead of drifting silently.
 */

import type { IngestedEvent } from "./event.js";

/**
 * Feature version stamped on every row. It is the read cutoff simulation and
 * optimization select by (`[featureVersion, occurredAt]`), and it matches the
 * version the ledger seed records for the dataset (`features-v1`). The dataset
 * metadata row (`FeatureMeta`) that names it belongs to task 4.4's pipeline.
 */
export const ANALYTICS_FEATURE_VERSION = "features-v1";

/**
 * One `PolicyFeatureRow`, without the store-managed `createdAt`.
 *
 * Field order follows the Prisma model so the two are easy to compare.
 */
export interface FeatureRowInput {
  // Identity and occurrence time.
  transactionId: string;
  featureVersion: string;
  occurredAt: Date;

  // Transaction amount.
  amountCents: number;
  currency: string;

  // Employee and department attributes, straight from the payload.
  employeeId: string;
  employeeName: string;
  departmentId: string;
  departmentName: string;
  seniority: string;
  employeeCountry: string;

  // Merchant attributes, straight from the payload.
  merchantId: string;
  merchantName: string;
  merchantCategory: string;
  merchantCountry: string;
  approvedVendor: boolean;

  // Time features derived from `occurredAt`.
  hourOfDay: number;
  dayOfWeek: number;
  isWeekend: boolean;

  // Spend aggregates. Placeholders in this sub-task; task 4.4 owns them.
  employeeDailySpendCents: number;
  employeeMonthlySpendCents: number;
  departmentMonthlySpendCents: number;
  employeeCategoryMonthlySpendCents: number;

  // Velocity and duplicate counts. Placeholders in this sub-task.
  employeeTxnCount24h: number;
  employeeTxnCount7d: number;
  employeeMerchantTxnCount30d: number;
  duplicateCount48h: number;

  // Behavior features.
  amountZscore: number;
  isNewMerchant: boolean;
  countryMismatch: boolean;
  isStory: boolean;

  // Derived outcome label fields: persisted for metrics, never policy input.
  riskOutcome: string;
  riskType: string;
  outcomeSource: string;
  labelMaturedAt: Date | null;

  // Report-only decision-time risk-engine score.
  riskScore: number | null;
  riskEngineVersion: string | null;
  riskScoreAsOf: Date | null;
}

/** Simple time features, derived from the occurrence time in UTC. */
export interface TimeFeatures {
  hourOfDay: number;
  dayOfWeek: number;
  isWeekend: boolean;
}

/**
 * Derive `hourOfDay`, `dayOfWeek`, and `isWeekend` from `occurredAt`.
 *
 * UTC on purpose: the seed and the reference feature rows use `getUTCHours()`
 * and `getUTCDay()`, so the derivation must not depend on the host time zone.
 */
export function timeFeatures(occurredAt: Date): TimeFeatures {
  const dayOfWeek = occurredAt.getUTCDay();
  return {
    hourOfDay: occurredAt.getUTCHours(),
    dayOfWeek,
    isWeekend: dayOfWeek === 0 || dayOfWeek === 6,
  };
}

export interface BuildFeatureRowOptions {
  /** Overrides the feature version stamped on the row; defaults to `features-v1`. */
  featureVersion?: string;
}

/**
 * Build the feature row for one event.
 *
 * Every field that the payload decides is copied verbatim. The computed
 * aggregate/velocity/duplicate/z-score/new-merchant features are written as the
 * deterministic placeholders below and are **not** parity values:
 *
 * | Column | Placeholder |
 * | --- | --- |
 * | `employeeDailySpendCents` | the transaction's own amount (no prior rows counted) |
 * | `employeeMonthlySpendCents` | the transaction's own amount |
 * | `departmentMonthlySpendCents` | the transaction's own amount |
 * | `employeeCategoryMonthlySpendCents` | the transaction's own amount |
 * | `employeeTxnCount24h` / `7d` | `0` — prior rows only, and none are counted yet |
 * | `employeeMerchantTxnCount30d` | `0` |
 * | `duplicateCount48h` | `0` |
 * | `amountZscore` | `0` |
 * | `isNewMerchant` | `false` — no merchant history is consulted yet |
 *
 * `countryMismatch` is *not* a placeholder: it follows from the payload alone
 * (`employee.country !== merchant.country`), so it is written exactly as task
 * 4.4 will. Task 4.4 replaces the placeholders with the recomputed features and
 * adds the parity test.
 */
export function buildFeatureRow(
  event: IngestedEvent,
  options: BuildFeatureRowOptions = {},
): FeatureRowInput {
  const { transaction } = event;
  return {
    transactionId: transaction.id,
    featureVersion: options.featureVersion ?? ANALYTICS_FEATURE_VERSION,
    occurredAt: transaction.occurredAt,

    amountCents: transaction.amountCents,
    currency: transaction.currency,

    employeeId: transaction.employee.id,
    employeeName: transaction.employee.name,
    departmentId: transaction.employee.departmentId,
    departmentName: transaction.employee.departmentName,
    seniority: transaction.employee.seniority,
    employeeCountry: transaction.employee.country,

    merchantId: transaction.merchant.id,
    merchantName: transaction.merchant.name,
    merchantCategory: transaction.merchant.category,
    merchantCountry: transaction.merchant.country,
    approvedVendor: transaction.merchant.approvedVendor,

    ...timeFeatures(transaction.occurredAt),

    // Placeholders for the task 4.4 feature pipeline: they count nothing but the
    // current transaction and must never be read as parity output.
    employeeDailySpendCents: transaction.amountCents,
    employeeMonthlySpendCents: transaction.amountCents,
    departmentMonthlySpendCents: transaction.amountCents,
    employeeCategoryMonthlySpendCents: transaction.amountCents,
    employeeTxnCount24h: 0,
    employeeTxnCount7d: 0,
    employeeMerchantTxnCount30d: 0,
    duplicateCount48h: 0,
    amountZscore: 0,
    isNewMerchant: false,

    // Decided by the payload, not by history.
    countryMismatch: transaction.employee.country !== transaction.merchant.country,
    isStory: transaction.isStory,

    riskOutcome: transaction.riskOutcome,
    riskType: transaction.riskType,
    outcomeSource: transaction.outcomeSource,
    labelMaturedAt: transaction.labelMaturedAt,

    riskScore: transaction.riskScore,
    riskEngineVersion: transaction.riskEngineVersion,
    riskScoreAsOf: transaction.riskScoreAsOf,
  };
}
