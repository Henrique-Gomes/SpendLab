/**
 * Response view builders shared by simulation and single-transaction evaluation.
 *
 * These are ported from the pre-split `apps/web/src/lib/sim/simulate.ts` without
 * changing a field, so the simulator UI and the decision drawer read exactly the
 * JSON they read before the split. Two adjustments are internal to the analytics
 * store's nullable columns:
 *
 * - `riskScore` is nullable in the ClickHouse feature row (the event may carry
 *   none) but the response contract has always had a number; an absent score is
 *   reported as `0`, which is the report-only "no signal" value and never feeds a
 *   rule.
 * - the label fields come from the shared label view (`src/sim/labels.ts`),
 *   which is the temporary `unknown`/`pending` view until phase 3 derives labels
 *   from the `transaction_outcomes` replica. These builders only serialize it.
 *
 * The label fields are attached here and nowhere else: the evaluator receives a
 * `PolicyContext` built from the row, never from a `RowLabel`.
 */

import type { Action, Decision, ReviewTier } from "@spendlab/domain/evaluator";
import type { ScoredRow } from "@spendlab/domain/metrics";
import type { OutcomeSource, RiskOutcome, RowLabel } from "@spendlab/domain/labels";
import { pendingLabel } from "./labels.js";
import type { FeatureRow } from "./types.js";

/** One decision row the simulator table renders without a second query. */
export type CompactDecision = {
  transactionId: string;
  occurredAt: string;
  amountCents: number;
  employeeId: string;
  employeeName: string;
  departmentId: string;
  departmentName: string;
  merchantId: string;
  merchantName: string;
  merchantCategory: string;
  merchantCountry: string;
  approvedVendor: boolean;
  action: Action;
  reviewTier: ReviewTier;
  reason: string;
  primary: { id: string; label: string; severity: "review" | "deny"; message: string } | null;
  matchedCount: number;
  baselineAction: Action | null;
  changed: boolean;
  isStory: boolean;
  riskOutcome: RiskOutcome;
  riskType: string;
  outcomeSource: OutcomeSource;
  labelMaturedAt: string;
  riskScore: number;
  riskEngineVersion: string | null;
  riskScoreAsOf: string | null;
};

/** The single-transaction view: policy inputs plus label and score provenance. */
export type EvaluationRowView = {
  transactionId: string;
  featureVersion: string;
  occurredAt: string;
  employeeId: string;
  employeeName: string;
  departmentId: string;
  departmentName: string;
  seniority: string;
  employeeCountry: string;
  merchantId: string;
  merchantName: string;
  merchantCategory: string;
  merchantCountry: string;
  approvedVendor: boolean;
  amountCents: number;
  currency: string;
  hourOfDay: number;
  dayOfWeek: number;
  isWeekend: boolean;
  employeeDailySpendCents: number;
  employeeMonthlySpendCents: number;
  departmentMonthlySpendCents: number;
  employeeCategoryMonthlySpendCents: number;
  employeeTxnCount24h: number;
  employeeTxnCount7d: number;
  employeeMerchantTxnCount30d: number;
  duplicateCount48h: number;
  amountZscore: number;
  isNewMerchant: boolean;
  countryMismatch: boolean;
  riskOutcome: RiskOutcome;
  riskType: string;
  outcomeSource: OutcomeSource;
  labelMaturedAt: string;
  riskScore: number;
  riskEngineVersion: string | null;
  riskScoreAsOf: string | null;
  isStory: boolean;
  createdAt: string;
};

/** One action change between a candidate and its baseline. */
export type Flip = {
  transactionId: string;
  amountCents: number;
  employeeName: string;
  merchantName: string;
  merchantCategory: string;
  from: Action;
  to: Action;
  reason: string;
};

/**
 * Project a feature row into the metrics/optimizer row: identical fields plus the
 * resolved label outcome. `computeMetrics` and the optimizer read the label from
 * `riskOutcome` only; `riskScore` is never read.
 */
export function toScoredRow(row: FeatureRow, label?: RowLabel | null): ScoredRow {
  return {
    ...row,
    riskScore: row.riskScore ?? 0,
    riskOutcome: label?.riskOutcome ?? "unknown",
  } as unknown as ScoredRow;
}

/** The compact decision row: identity, action, comparison, label, score. */
export function compactDecision(
  row: FeatureRow,
  decision: Decision,
  baseline: Decision | null,
  label?: RowLabel | null,
): CompactDecision {
  const resolved = label ?? pendingLabel(row);
  return {
    transactionId: row.transactionId,
    occurredAt: row.occurredAt.toISOString(),
    amountCents: row.amountCents,
    employeeId: row.employeeId,
    employeeName: row.employeeName,
    departmentId: row.departmentId,
    departmentName: row.departmentName,
    merchantId: row.merchantId,
    merchantName: row.merchantName,
    merchantCategory: row.merchantCategory,
    merchantCountry: row.merchantCountry,
    approvedVendor: row.approvedVendor,
    action: decision.action,
    reviewTier: decision.reviewTier,
    reason: decision.reason,
    primary: decision.primary
      ? {
          id: decision.primary.id,
          label: decision.primary.label,
          severity: decision.primary.severity,
          message: decision.primary.message,
        }
      : null,
    matchedCount: decision.matched.length,
    baselineAction: baseline?.action ?? null,
    changed: baseline ? baseline.action !== decision.action : false,
    isStory: row.isStory,
    riskOutcome: resolved.riskOutcome,
    riskType: resolved.riskType,
    outcomeSource: resolved.outcomeSource,
    labelMaturedAt: resolved.labelMaturedAt.toISOString(),
    riskScore: row.riskScore ?? 0,
    riskEngineVersion: row.riskEngineVersion,
    riskScoreAsOf: row.riskScoreAsOf ? row.riskScoreAsOf.toISOString() : null,
  };
}

/** The drawer's row: every policy input plus the derived label and score provenance. */
export function evaluationRowView(row: FeatureRow, label: RowLabel): EvaluationRowView {
  return {
    transactionId: row.transactionId,
    featureVersion: row.featureVersion,
    occurredAt: row.occurredAt.toISOString(),
    employeeId: row.employeeId,
    employeeName: row.employeeName,
    departmentId: row.departmentId,
    departmentName: row.departmentName,
    seniority: row.seniority,
    employeeCountry: row.employeeCountry,
    merchantId: row.merchantId,
    merchantName: row.merchantName,
    merchantCategory: row.merchantCategory,
    merchantCountry: row.merchantCountry,
    approvedVendor: row.approvedVendor,
    amountCents: row.amountCents,
    currency: row.currency,
    hourOfDay: row.hourOfDay,
    dayOfWeek: row.dayOfWeek,
    isWeekend: row.isWeekend,
    employeeDailySpendCents: row.employeeDailySpendCents,
    employeeMonthlySpendCents: row.employeeMonthlySpendCents,
    departmentMonthlySpendCents: row.departmentMonthlySpendCents,
    employeeCategoryMonthlySpendCents: row.employeeCategoryMonthlySpendCents,
    employeeTxnCount24h: row.employeeTxnCount24h,
    employeeTxnCount7d: row.employeeTxnCount7d,
    employeeMerchantTxnCount30d: row.employeeMerchantTxnCount30d,
    duplicateCount48h: row.duplicateCount48h,
    amountZscore: row.amountZscore,
    isNewMerchant: row.isNewMerchant,
    countryMismatch: row.countryMismatch,
    riskOutcome: label.riskOutcome,
    riskType: label.riskType,
    outcomeSource: label.outcomeSource,
    labelMaturedAt: label.labelMaturedAt.toISOString(),
    riskScore: row.riskScore ?? 0,
    riskEngineVersion: row.riskEngineVersion,
    riskScoreAsOf: row.riskScoreAsOf ? row.riskScoreAsOf.toISOString() : null,
    isStory: row.isStory,
    createdAt: row.createdAt.toISOString(),
  };
}
