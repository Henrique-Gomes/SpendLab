/**
 * Single-transaction builder logic (`simulate-single-transaction`).
 *
 * The builder page is a form over every `PolicyContext` input. This module owns
 * the pieces that are worth testing on their own:
 *
 * - **UTC time derivation.** The operator picks an occurrence time; engine time
 *   fields are derived with `timeFeatures` from `@spendlab/domain/features`, the
 *   same function the ingestion pipeline uses. A `datetime-local` value has no
 *   zone, so it is read as UTC; any other value must be an ISO date-time with a
 *   zone. Nothing depends on the browser's time zone.
 * - **Input parsing.** Amounts are entered in dollars and sent as integer cents;
 *   counts are non-negative integers; the z-score is a finite number.
 * - **The wire request.** `buildEvaluationRequest` returns the exact
 *   `{ policyVersionId, context }` body `POST /api/evaluate` accepts, with the
 *   occurrence time as an ISO string. It returns every field or a message naming
 *   the inputs that need fixing — it never sends a partial context.
 *
 * There is no persistence anywhere in this module or the page: the result lives
 * in React state and the request writes nothing.
 */

import type { PolicyContext } from "@spendlab/domain/evaluator";
import { timeFeatures, type TimeFeatures } from "@spendlab/domain/features";

/** The builder form: every control value is a string or a boolean. */
export type BuilderForm = {
  /** Identity. */
  transactionId: string;
  /** `datetime-local` value (`YYYY-MM-DDTHH:mm`), read as UTC. */
  occurredAt: string;
  /** Amount and currency. */
  amount: string;
  currency: string;

  /** Employee and department attributes. */
  employeeId: string;
  employeeName: string;
  departmentId: string;
  departmentName: string;
  seniority: string;
  employeeCountry: string;

  /** Merchant attributes. */
  merchantId: string;
  merchantName: string;
  merchantCategory: string;
  merchantCountry: string;
  approvedVendor: boolean;

  /** Spend aggregates, in dollars. */
  employeeDailySpend: string;
  employeeMonthlySpend: string;
  departmentMonthlySpend: string;
  employeeCategoryMonthlySpend: string;

  /** Velocity and duplicate counts. */
  employeeTxnCount24h: string;
  employeeTxnCount7d: string;
  employeeMerchantTxnCount30d: string;
  duplicateCount48h: string;

  /** Behavior features and flags. */
  amountZscore: string;
  isNewMerchant: boolean;
  countryMismatch: boolean;
  isStory: boolean;
};

/**
 * The default form: the seeded policy's near-cap story — `$480` software renewal
 * at 23:30 UTC on a Monday. It lands in the near-cap band and after hours, so the
 * first evaluation is a `review` with two hits and the full check list.
 */
export const DEFAULT_BUILDER_FORM: BuilderForm = {
  transactionId: "hyp_0001",
  occurredAt: "2025-03-03T23:30",
  amount: "480.00",
  currency: "USD",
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
  employeeDailySpend: "480.00",
  employeeMonthlySpend: "1200.00",
  departmentMonthlySpend: "84000.00",
  employeeCategoryMonthlySpend: "480.00",
  employeeTxnCount24h: "1",
  employeeTxnCount7d: "4",
  employeeMerchantTxnCount30d: "9",
  duplicateCount48h: "0",
  amountZscore: "0.4",
  isNewMerchant: false,
  countryMismatch: false,
  isStory: false,
};

/** The wire context: `PolicyContext` with the occurrence time as an ISO string. */
export type BuilderContext = Omit<PolicyContext, "occurredAt"> & { occurredAt: string };

/** `POST /api/evaluate` body built from the form. */
export type BuilderEvaluationRequest = {
  policyVersionId: string;
  context: BuilderContext;
};

/** A built request, or the inputs that block it. */
export type BuilderBuildResult =
  | { ok: true; request: BuilderEvaluationRequest }
  | { ok: false; message: string };

/** `datetime-local` value shape (no zone). */
const DATETIME_LOCAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

/** An ISO date-time with an explicit zone. */
const ISO_ZONED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

/** Dollar amount: digits with up to two decimals (a leading `$` and commas are accepted). */
const MONEY = /^\d+(\.\d{1,2})?$/;

/** Non-negative integer count. */
const COUNT = /^\d+$/;

/** Finite z-score. */
const ZSCORE = /^-?\d+(\.\d+)?$/;

/** The largest count the API accepts (mirrors the simopt schema). */
export const MAX_COUNT = 1_000_000;

/**
 * Parse the occurrence time as UTC.
 *
 * A `datetime-local` value has no zone, so it is pinned to UTC (`Z`); the builder
 * label says so. Any other value must be ISO with a zone, so a host-local string
 * can never leak a machine-dependent hour into the decision. `null` means invalid.
 */
export function parseOccurrence(value: string): Date | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;

  let normalized: string;
  if (DATETIME_LOCAL.test(trimmed)) {
    normalized = `${trimmed}:00.000Z`;
  } else if (ISO_ZONED.test(trimmed)) {
    normalized = trimmed;
  } else {
    return null;
  }

  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Derive the engine time fields for the selected occurrence time, in UTC. */
export function deriveOccurrence(value: string): TimeFeatures | null {
  const date = parseOccurrence(value);
  return date === null ? null : timeFeatures(date);
}

/** Parse a dollar amount into integer cents; `null` when it is not an amount. */
export function dollarsToCents(value: string): number | null {
  const normalized = value.trim().replace(/^\$/, "").replaceAll(",", "");
  if (!MONEY.test(normalized)) return null;
  const cents = Math.round(Number(normalized) * 100);
  return Number.isSafeInteger(cents) && cents >= 0 ? cents : null;
}

/** Parse a non-negative integer count within the API's bound. */
export function parseCount(value: string): number | null {
  const trimmed = value.trim();
  if (!COUNT.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed <= MAX_COUNT ? parsed : null;
}

/** Parse a finite z-score. */
export function parseZscore(value: string): number | null {
  const trimmed = value.trim();
  if (!ZSCORE.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Build the `POST /api/evaluate` body from the form.
 *
 * Collects every problem before answering, so the operator fixes one round of
 * inputs rather than one field at a time. The returned context is complete or the
 * call fails; a partial context is never sent.
 */
export function buildEvaluationRequest(
  form: BuilderForm,
  policyVersionId: string,
): BuilderBuildResult {
  const problems: string[] = [];

  const text = (value: string, field: string): string => {
    const trimmed = value.trim();
    if (trimmed.length === 0) problems.push(`${field} is required`);
    return trimmed;
  };
  const money = (value: string, field: string): number => {
    const cents = dollarsToCents(value);
    if (cents === null) problems.push(`${field} must be a dollar amount`);
    return cents ?? 0;
  };
  const count = (value: string, field: string): number => {
    const parsed = parseCount(value);
    if (parsed === null) problems.push(`${field} must be a whole number (0–${MAX_COUNT})`);
    return parsed ?? 0;
  };
  const zscore = (value: string): number => {
    const parsed = parseZscore(value);
    if (parsed === null) problems.push("Amount z-score must be a number");
    return parsed ?? 0;
  };

  const versionId = policyVersionId.trim();
  if (versionId.length === 0) problems.push("Policy version is required");

  const occurredAt = parseOccurrence(form.occurredAt);
  if (occurredAt === null) {
    problems.push("Occurrence time must be a date and time (UTC)");
  }
  const time = occurredAt === null ? null : timeFeatures(occurredAt);

  // Typed as `BuilderContext`, so the compiler holds the field list to
  // `PolicyContext`; the values themselves are validated above.
  const context: BuilderContext = {
    transactionId: text(form.transactionId, "Transaction id"),
    occurredAt: occurredAt?.toISOString() ?? "",
    employeeId: text(form.employeeId, "Employee id"),
    employeeName: text(form.employeeName, "Employee name"),
    departmentId: text(form.departmentId, "Department id"),
    departmentName: text(form.departmentName, "Department name"),
    seniority: text(form.seniority, "Seniority"),
    employeeCountry: text(form.employeeCountry, "Employee country"),
    merchantId: text(form.merchantId, "Merchant id"),
    merchantName: text(form.merchantName, "Merchant name"),
    merchantCategory: text(form.merchantCategory, "Merchant category"),
    merchantCountry: text(form.merchantCountry, "Merchant country"),
    approvedVendor: form.approvedVendor,
    amountCents: money(form.amount, "Amount"),
    currency: text(form.currency, "Currency"),
    hourOfDay: time?.hourOfDay ?? 0,
    dayOfWeek: time?.dayOfWeek ?? 0,
    isWeekend: time?.isWeekend ?? false,
    employeeDailySpendCents: money(form.employeeDailySpend, "Employee daily spend"),
    employeeMonthlySpendCents: money(form.employeeMonthlySpend, "Employee monthly spend"),
    departmentMonthlySpendCents: money(form.departmentMonthlySpend, "Department monthly spend"),
    employeeCategoryMonthlySpendCents: money(
      form.employeeCategoryMonthlySpend,
      "Employee category monthly spend",
    ),
    employeeTxnCount24h: count(form.employeeTxnCount24h, "Transactions in 24h"),
    employeeTxnCount7d: count(form.employeeTxnCount7d, "Transactions in 7d"),
    employeeMerchantTxnCount30d: count(form.employeeMerchantTxnCount30d, "Merchant transactions in 30d"),
    duplicateCount48h: count(form.duplicateCount48h, "Duplicates in 48h"),
    amountZscore: zscore(form.amountZscore),
    isNewMerchant: form.isNewMerchant,
    countryMismatch: form.countryMismatch,
    isStory: form.isStory,
  };

  if (problems.length > 0) {
    return { ok: false, message: problems.join(" · ") };
  }

  return { ok: true, request: { policyVersionId: versionId, context } };
}
