/**
 * Map a validated `TransactionCreated` v1 event to one `PolicyFeatureRow`.
 *
 * This module owns the part of the feature row that the payload alone decides:
 * identity, occurrence time, amount and currency, employee/department and
 * merchant attributes, the story flag, the derived label fields, the report-only
 * risk-engine fields, and the simple time features (`hourOfDay`, `dayOfWeek`,
 * `isWeekend`) derived from `occurredAt` in UTC.
 *
 * It does **not** own the history-dependent features. Spend aggregates, velocity
 * counts, duplicate detection, z-score, and new-merchant come from the feature
 * pipeline (`feature-pipeline.ts`), which recomputes them from the persisted
 * rows inside the same batch transaction, after this row is upserted and before
 * the watermark moves. The insert therefore carries
 * {@link featuresWithoutHistory} — the honest "no prior rows" answer, not a
 * parity value — and the pipeline replaces it before the transaction commits, so
 * no reader can observe it.
 *
 * The row shape mirrors the ClickHouse feature row (`clickhouse/ddl.ts`, mapped
 * by `clickhouse/mapper.ts`) exactly; the store binds it to the ClickHouse types
 * with `satisfies`, so a schema change fails the type check instead of drifting
 * silently.
 */

import {
  FEATURE_VERSION,
  featuresWithoutHistory,
  timeFeatures,
  type TimeFeatures,
} from "@spendlab/domain/features";
import type { IngestedEvent } from "./event.js";

/**
 * Feature version stamped on every row. It is the read cutoff simulation and
 * optimization select by (`[featureVersion, occurredAt]`), it matches the
 * version the ledger seed records for the dataset (`features-v1`), and the
 * feature pipeline recomputes one feature version at a time.
 */
export const ANALYTICS_FEATURE_VERSION = FEATURE_VERSION;

/** Simple time features, derived from the occurrence time in UTC. */
export { timeFeatures, type TimeFeatures };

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

  // Spend aggregates: inserted as the no-history value, then recomputed by the
  // feature pipeline in the same transaction.
  employeeDailySpendCents: number;
  employeeMonthlySpendCents: number;
  departmentMonthlySpendCents: number;
  employeeCategoryMonthlySpendCents: number;

  // Velocity and duplicate counts: same lifecycle as the spend aggregates.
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

export interface BuildFeatureRowOptions {
  /** Overrides the feature version stamped on the row; defaults to `features-v1`. */
  featureVersion?: string;
}

/**
 * Build the feature row for one event.
 *
 * Every field that the payload decides is copied verbatim; the label and
 * risk-engine fields are carried through untouched, because the consumer
 * persists them for metrics and must never derive a policy label itself.
 *
 * The computed columns hold the documented no-history values (the current
 * amount as the whole spend window, every count zero, the merchant unseen) and
 * are replaced by the pipeline before the batch commits.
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

    // Computed columns: the no-history state, corrected by the pipeline.
    ...featuresWithoutHistory({
      occurredAt: transaction.occurredAt,
      amountCents: transaction.amountCents,
      employeeCountry: transaction.employee.country,
      merchantCountry: transaction.merchant.country,
    }),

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
