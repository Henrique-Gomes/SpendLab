/**
 * Typed `PolicyFeatureRow` ↔ ClickHouse row mapping.
 *
 * The ClickHouse table speaks snake_case and millisecond `DateTime64(3, 'UTC')`
 * text; the rest of simopt speaks the camelCase `FeatureRowInput` of
 * `src/ingest/feature-row.ts`. This module is that translation and nothing else:
 * no defaults, no derived features, no I/O. The feature pipeline still owns every
 * computed column, and the consumer still decides which payload becomes a row.
 *
 * Timestamps are formatted as ClickHouse's canonical `YYYY-MM-DD HH:MM:SS.mmm`
 * UTC text. On the way back, a space-separated value is interpreted as UTC — the
 * JavaScript `Date` parser would read it as local time, which would make a read
 * depend on the host time zone.
 *
 * `FEATURE_ROW_COLUMNS` (`./ddl.ts`) is the single column list; a unit test
 * asserts this mapper's keys are exactly that list, so a DDL change cannot pass
 * without a mapper change.
 */

import type { FeatureRowInput } from "../ingest/feature-row.js";

/** One feature row as the ClickHouse table stores it (write columns only). */
export interface ClickHouseFeatureRow {
  transaction_id: string;
  feature_version: string;
  occurred_at: string;
  amount_cents: number;
  currency: string;
  employee_id: string;
  employee_name: string;
  department_id: string;
  department_name: string;
  seniority: string;
  employee_country: string;
  merchant_id: string;
  merchant_name: string;
  merchant_category: string;
  merchant_country: string;
  approved_vendor: boolean;
  hour_of_day: number;
  day_of_week: number;
  is_weekend: boolean;
  employee_daily_spend_cents: number;
  employee_monthly_spend_cents: number;
  department_monthly_spend_cents: number;
  employee_category_monthly_spend_cents: number;
  employee_txn_count_24h: number;
  employee_txn_count_7d: number;
  employee_merchant_txn_count_30d: number;
  duplicate_count_48h: number;
  amount_zscore: number;
  is_new_merchant: boolean;
  country_mismatch: boolean;
  is_story: boolean;
  risk_outcome: string;
  risk_type: string;
  outcome_source: string;
  label_matured_at: string | null;
  risk_score: number | null;
  risk_engine_version: string | null;
  risk_score_as_of: string | null;
}

/** A row read back from ClickHouse: the write columns plus the write time. */
export type ClickHouseStoredFeatureRow = ClickHouseFeatureRow & { created_at?: string };

/** `YYYY-MM-DD HH:MM:SS.mmm`, the canonical DateTime64(3) text in UTC. */
const CANONICAL_PATTERN = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,9})?$/;

/**
 * Format a date for a `DateTime64(3, 'UTC')` column.
 *
 * Millisecond precision, UTC, space separator: exactly what ClickHouse emits in
 * `JSONEachRow`, so an insert and a read-back use the same representation.
 */
export function formatClickHouseDateTime(value: Date): string {
  if (Number.isNaN(value.getTime())) {
    throw new Error("cannot format an invalid Date for ClickHouse");
  }
  return value.toISOString().slice(0, 23).replace("T", " ");
}

/**
 * Parse a ClickHouse `DateTime64(3, 'UTC')` value into a `Date`.
 *
 * Accepts the canonical space form (interpreted as UTC, not local time) and any
 * ISO 8601 form ClickHouse may return when a different format or session is in
 * play. An unparseable value is an error: silently substituting a date would
 * corrupt a simulation cutoff.
 */
export function parseClickHouseDateTime(value: string): Date {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error("cannot parse an empty ClickHouse timestamp");
  }
  const iso = CANONICAL_PATTERN.test(trimmed)
    ? `${trimmed.replace(" ", "T")}Z`
    : trimmed.replace(" ", "T");
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`cannot parse ClickHouse timestamp "${value}"`);
  }
  return parsed;
}

function formatNullableDateTime(value: Date | null): string | null {
  return value === null ? null : formatClickHouseDateTime(value);
}

function parseNullableDateTime(value: string | null): Date | null {
  return value === null ? null : parseClickHouseDateTime(value);
}

/** Map one `FeatureRowInput` to the ClickHouse write row. */
export function toClickHouseFeatureRow(row: FeatureRowInput): ClickHouseFeatureRow {
  return {
    transaction_id: row.transactionId,
    feature_version: row.featureVersion,
    occurred_at: formatClickHouseDateTime(row.occurredAt),

    amount_cents: row.amountCents,
    currency: row.currency,

    employee_id: row.employeeId,
    employee_name: row.employeeName,
    department_id: row.departmentId,
    department_name: row.departmentName,
    seniority: row.seniority,
    employee_country: row.employeeCountry,

    merchant_id: row.merchantId,
    merchant_name: row.merchantName,
    merchant_category: row.merchantCategory,
    merchant_country: row.merchantCountry,
    approved_vendor: row.approvedVendor,

    hour_of_day: row.hourOfDay,
    day_of_week: row.dayOfWeek,
    is_weekend: row.isWeekend,

    employee_daily_spend_cents: row.employeeDailySpendCents,
    employee_monthly_spend_cents: row.employeeMonthlySpendCents,
    department_monthly_spend_cents: row.departmentMonthlySpendCents,
    employee_category_monthly_spend_cents: row.employeeCategoryMonthlySpendCents,

    employee_txn_count_24h: row.employeeTxnCount24h,
    employee_txn_count_7d: row.employeeTxnCount7d,
    employee_merchant_txn_count_30d: row.employeeMerchantTxnCount30d,
    duplicate_count_48h: row.duplicateCount48h,

    amount_zscore: row.amountZscore,
    is_new_merchant: row.isNewMerchant,
    country_mismatch: row.countryMismatch,
    is_story: row.isStory,

    risk_outcome: row.riskOutcome,
    risk_type: row.riskType,
    outcome_source: row.outcomeSource,
    label_matured_at: formatNullableDateTime(row.labelMaturedAt),

    risk_score: row.riskScore,
    risk_engine_version: row.riskEngineVersion,
    risk_score_as_of: formatNullableDateTime(row.riskScoreAsOf),
  };
}

/** Map a batch of feature rows; the insert order is preserved. */
export function toClickHouseFeatureRows(
  rows: readonly FeatureRowInput[],
): ClickHouseFeatureRow[] {
  return rows.map(toClickHouseFeatureRow);
}

/**
 * Map a stored ClickHouse row back to the service's feature-row shape.
 *
 * `created_at` is store-managed and therefore ignored: it is not a policy input
 * and not part of `FeatureRowInput`.
 */
export function fromClickHouseFeatureRow(row: ClickHouseStoredFeatureRow): FeatureRowInput {
  return {
    transactionId: row.transaction_id,
    featureVersion: row.feature_version,
    occurredAt: parseClickHouseDateTime(row.occurred_at),

    amountCents: row.amount_cents,
    currency: row.currency,

    employeeId: row.employee_id,
    employeeName: row.employee_name,
    departmentId: row.department_id,
    departmentName: row.department_name,
    seniority: row.seniority,
    employeeCountry: row.employee_country,

    merchantId: row.merchant_id,
    merchantName: row.merchant_name,
    merchantCategory: row.merchant_category,
    merchantCountry: row.merchant_country,
    approvedVendor: row.approved_vendor,

    hourOfDay: row.hour_of_day,
    dayOfWeek: row.day_of_week,
    isWeekend: row.is_weekend,

    employeeDailySpendCents: row.employee_daily_spend_cents,
    employeeMonthlySpendCents: row.employee_monthly_spend_cents,
    departmentMonthlySpendCents: row.department_monthly_spend_cents,
    employeeCategoryMonthlySpendCents: row.employee_category_monthly_spend_cents,

    employeeTxnCount24h: row.employee_txn_count_24h,
    employeeTxnCount7d: row.employee_txn_count_7d,
    employeeMerchantTxnCount30d: row.employee_merchant_txn_count_30d,
    duplicateCount48h: row.duplicate_count_48h,

    amountZscore: row.amount_zscore,
    isNewMerchant: row.is_new_merchant,
    countryMismatch: row.country_mismatch,
    isStory: row.is_story,

    riskOutcome: row.risk_outcome,
    riskType: row.risk_type,
    outcomeSource: row.outcome_source,
    labelMaturedAt: parseNullableDateTime(row.label_matured_at),

    riskScore: row.risk_score,
    riskEngineVersion: row.risk_engine_version,
    riskScoreAsOf: parseNullableDateTime(row.risk_score_as_of),
  };
}
