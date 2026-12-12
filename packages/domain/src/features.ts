/**
 * Deterministic reference feature computation.
 *
 * One algorithm, two callers:
 *
 * - the ledger seed builds its in-memory reference rows with it
 *   (`apps/ledger/src/seed/dataset.ts`), which is where the documented dataset
 *   numbers come from;
 * - the simopt feature pipeline recomputes every persisted analytics row with it
 *   (`apps/simopt/src/ingest/feature-pipeline.ts`).
 *
 * Sharing the code is what makes "after a complete drain the analytics feature
 * rows match the reference rows exactly" true by construction instead of by
 * coincidence. Do not fork it: a second copy would be a second definition of
 * velocity, duplicate, spend-window, and z-score semantics.
 *
 * The computation is order-independent in one direction only: it sorts its
 * input by occurrence time and then by transaction id — the reference order —
 * so the caller may hand it rows in any order (queue arrival order, Postgres
 * order, generation order) and still gets identical results.
 *
 * Everything here is pure: no clock, no randomness, no I/O.
 *
 * Cost: `computeFeatureRows` is the reference's own algorithm, which keeps one
 * history entry per transaction per employee and filters it for every row. It is
 * O(N × H) with H the per-employee history length (≈ N / employees), so a full
 * pass over the 30,010-row seed is ~10^7 comparisons and completes in well under
 * a second. Callers that recompute after every micro-batch pay O(N × H) per
 * batch, which is why the ingestion pipeline prefers large batches.
 */

import { sha256 } from "./hash";

/** Feature version stamped on the reference rows and on the analytics rows. */
export const FEATURE_VERSION = "features-v1";

/** Fixed RNG seed of the deterministic dataset. Changing it changes every row. */
export const DATASET_SEED = 1337;

/**
 * The documented dataset fingerprint: SHA-256 over
 * `{ seed, featureVersion, rows, totalAmountCents, first, last }`, where `first`
 * and `last` are the first and last transaction ids in occurred-time order.
 *
 * The ledger computes it from its committed rows and the analytics store
 * recomputes it from its feature rows, so the two stores can prove they hold the
 * same dataset.
 */
export const REFERENCE_FINGERPRINT =
  "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb";

const DAY_MS = 86_400_000;

/** The exact object the dataset fingerprint hashes. */
export interface DatasetFingerprintInput {
  seed: number;
  featureVersion: string;
  /** Distinct rows in the dataset. */
  rows: number;
  totalAmountCents: number;
  /** First transaction id in occurred-time order. */
  first: string | null;
  /** Last transaction id in occurred-time order. */
  last: string | null;
}

/** SHA-256 of the documented dataset identity (see {@link REFERENCE_FINGERPRINT}). */
export function datasetFingerprint(input: DatasetFingerprintInput): string {
  return sha256(
    JSON.stringify({
      seed: input.seed,
      featureVersion: input.featureVersion,
      rows: input.rows,
      totalAmountCents: input.totalAmountCents,
      first: input.first,
      last: input.last,
    }),
  );
}

/**
 * Everything the feature computation reads from a transaction.
 *
 * It is a structural subset of the ledger's committed transaction, of the
 * `TransactionCreated` v1 payload, and of a persisted `PolicyFeatureRow`, so the
 * seed, the consumer, and the pipeline can all hand it their own row type.
 */
export interface FeatureComputationInput {
  transactionId: string;
  occurredAt: Date;
  amountCents: number;
  employeeId: string;
  departmentId: string;
  employeeCountry: string;
  merchantId: string;
  merchantCategory: string;
  merchantCountry: string;
}

/** Simple time features, derived from the occurrence time in UTC. */
export interface TimeFeatures {
  hourOfDay: number;
  dayOfWeek: number;
  isWeekend: boolean;
}

/**
 * Every computed feature column of `PolicyFeatureRow`.
 *
 * These are the columns neither the ledger nor the event payload can decide:
 * they depend on the rows that came before.
 */
export interface ComputedFeatures extends TimeFeatures {
  /** Spend aggregates. Each includes the current transaction's amount. */
  employeeDailySpendCents: number;
  employeeMonthlySpendCents: number;
  departmentMonthlySpendCents: number;
  employeeCategoryMonthlySpendCents: number;

  /** Velocity and duplicate counts. Prior rows only, current row excluded. */
  employeeTxnCount24h: number;
  employeeTxnCount7d: number;
  employeeMerchantTxnCount30d: number;
  duplicateCount48h: number;

  /** Behavior features. */
  amountZscore: number;
  isNewMerchant: boolean;
  countryMismatch: boolean;
}

/** One computed row, keyed by the transaction it belongs to. */
export interface ComputedFeatureRow {
  transactionId: string;
  features: ComputedFeatures;
}

/**
 * The reference order: occurrence time ascending, transaction id breaking ties.
 *
 * `localeCompare` is deliberate: it is what the reference pipeline has always
 * used, so the seed and the pipeline break ties the same way.
 */
export function compareByOccurrence(
  left: { transactionId: string; occurredAt: Date },
  right: { transactionId: string; occurredAt: Date },
): number {
  return (
    left.occurredAt.getTime() - right.occurredAt.getTime() ||
    left.transactionId.localeCompare(right.transactionId)
  );
}

/**
 * Derive `hourOfDay`, `dayOfWeek`, and `isWeekend` from `occurredAt`.
 *
 * UTC on purpose: the reference rows use `getUTCHours()`/`getUTCDay()`, so the
 * derivation must never depend on the host time zone.
 */
export function timeFeatures(occurredAt: Date): TimeFeatures {
  const dayOfWeek = occurredAt.getUTCDay();
  return {
    hourOfDay: occurredAt.getUTCHours(),
    dayOfWeek,
    isWeekend: dayOfWeek === 0 || dayOfWeek === 6,
  };
}

/**
 * The z-score of an amount against the employee's prior amounts in the same
 * merchant category, rounded to four decimals.
 *
 * Fewer than three priors is `0` (not enough history to call anything unusual)
 * and a zero standard deviation is `0` (nothing to measure against).
 */
export function amountZscoreOf(priorAmounts: readonly number[], amount: number): number {
  if (priorAmounts.length < 3) {
    return 0;
  }
  const mean = priorAmounts.reduce((sum, value) => sum + value, 0) / priorAmounts.length;
  const variance =
    priorAmounts.reduce((sum, value) => sum + (value - mean) ** 2, 0) / priorAmounts.length;
  const deviation = Math.sqrt(variance);
  if (deviation === 0) {
    return 0;
  }
  return Number(((amount - mean) / deviation).toFixed(4));
}

/**
 * Features of a transaction with no prior rows: the current amount is the whole
 * spend window, every count is zero, nothing has been seen before.
 *
 * The ingestion pipeline writes this when it inserts a row and replaces it with
 * the recomputed values in the same transaction; it is the honest answer for "no
 * history", never a parity value.
 */
export function featuresWithoutHistory(input: {
  occurredAt: Date;
  amountCents: number;
  employeeCountry: string;
  merchantCountry: string;
}): ComputedFeatures {
  return {
    ...timeFeatures(input.occurredAt),
    employeeDailySpendCents: input.amountCents,
    employeeMonthlySpendCents: input.amountCents,
    departmentMonthlySpendCents: input.amountCents,
    employeeCategoryMonthlySpendCents: input.amountCents,
    employeeTxnCount24h: 0,
    employeeTxnCount7d: 0,
    employeeMerchantTxnCount30d: 0,
    duplicateCount48h: 0,
    amountZscore: 0,
    isNewMerchant: true,
    countryMismatch: input.employeeCountry !== input.merchantCountry,
  };
}

/**
 * Compute every feature row for a set of transactions.
 *
 * The returned rows are in occurrence order (the reference order), so
 * `rows[0]` and `rows[rows.length - 1]` are the dataset window edges the
 * fingerprint uses.
 *
 * Semantics, unchanged from the reference builder:
 *
 * - velocity counts look at strictly earlier rows (`at > this - window &&
 *   at < this`), so rows that share an occurrence time never count each other;
 * - the 30-day merchant count and the 48-hour duplicate count are per employee
 *   (and, for duplicates, per employee + merchant + amount);
 * - spend aggregates are running totals that include the current transaction and
 *   are keyed by employee-day, employee-month, department-month, and
 *   employee-category-month, keyed on the UTC calendar;
 * - the z-score compares the amount with the employee's prior amounts in the
 *   same merchant category.
 */
export function computeFeatureRows(
  inputs: readonly FeatureComputationInput[],
): ComputedFeatureRow[] {
  const historyByEmployee = new Map<
    string,
    { at: number; merchantId: string; amountCents: number }[]
  >();
  const dailySpend = new Map<string, number>();
  const monthlySpend = new Map<string, number>();
  const departmentMonthlySpend = new Map<string, number>();
  const categoryMonthlySpend = new Map<string, number>();
  const duplicateHistory = new Map<string, number[]>();
  const categoryAmounts = new Map<string, number[]>();

  const sorted = [...inputs].sort(compareByOccurrence);
  const rows: ComputedFeatureRow[] = [];

  for (const transaction of sorted) {
    const at = transaction.occurredAt.getTime();
    const history = historyByEmployee.get(transaction.employeeId) ?? [];

    const employeeTxnCount24h = history.filter(
      (item) => item.at > at - DAY_MS && item.at < at,
    ).length;
    const employeeTxnCount7d = history.filter(
      (item) => item.at > at - 7 * DAY_MS && item.at < at,
    ).length;
    const employeeMerchantTxnCount30d = history.filter(
      (item) =>
        item.merchantId === transaction.merchantId && item.at > at - 30 * DAY_MS && item.at < at,
    ).length;

    const duplicateKey = `${transaction.employeeId}|${transaction.merchantId}|${transaction.amountCents}`;
    const duplicateCount48h = (duplicateHistory.get(duplicateKey) ?? []).filter(
      (timestamp) => timestamp > at - 2 * DAY_MS && timestamp < at,
    ).length;

    const categoryKey = `${transaction.employeeId}|${transaction.merchantCategory}`;
    const priorCategoryAmounts = categoryAmounts.get(categoryKey) ?? [];
    const isNewMerchant = !history.some((item) => item.merchantId === transaction.merchantId);
    const countryMismatch = transaction.merchantCountry !== transaction.employeeCountry;
    const amountZscore = amountZscoreOf(priorCategoryAmounts, transaction.amountCents);

    const date = transaction.occurredAt;
    const day = date.toISOString().slice(0, 10);
    const month = date.toISOString().slice(0, 7);
    const dayKey = `${transaction.employeeId}|${day}`;
    const monthKey = `${transaction.employeeId}|${month}`;
    const departmentKey = `${transaction.departmentId}|${month}`;
    const employeeCategoryKey = `${transaction.employeeId}|${transaction.merchantCategory}|${month}`;

    const employeeDailySpendCents = (dailySpend.get(dayKey) ?? 0) + transaction.amountCents;
    const employeeMonthlySpendCents = (monthlySpend.get(monthKey) ?? 0) + transaction.amountCents;
    const departmentMonthlySpendCents =
      (departmentMonthlySpend.get(departmentKey) ?? 0) + transaction.amountCents;
    const employeeCategoryMonthlySpendCents =
      (categoryMonthlySpend.get(employeeCategoryKey) ?? 0) + transaction.amountCents;

    dailySpend.set(dayKey, employeeDailySpendCents);
    monthlySpend.set(monthKey, employeeMonthlySpendCents);
    departmentMonthlySpend.set(departmentKey, departmentMonthlySpendCents);
    categoryMonthlySpend.set(employeeCategoryKey, employeeCategoryMonthlySpendCents);

    history.push({
      at,
      merchantId: transaction.merchantId,
      amountCents: transaction.amountCents,
    });
    historyByEmployee.set(transaction.employeeId, history);
    duplicateHistory.set(duplicateKey, [...(duplicateHistory.get(duplicateKey) ?? []), at]);
    categoryAmounts.set(categoryKey, [...priorCategoryAmounts, transaction.amountCents]);

    rows.push({
      transactionId: transaction.transactionId,
      features: {
        ...timeFeatures(date),
        employeeDailySpendCents,
        employeeMonthlySpendCents,
        departmentMonthlySpendCents,
        employeeCategoryMonthlySpendCents,
        employeeTxnCount24h,
        employeeTxnCount7d,
        employeeMerchantTxnCount30d,
        duplicateCount48h,
        amountZscore,
        isNewMerchant,
        countryMismatch,
      },
    });
  }

  return rows;
}

/** Field-by-field equality of two computed feature sets. */
export function featuresEqual(left: ComputedFeatures, right: ComputedFeatures): boolean {
  return (
    left.hourOfDay === right.hourOfDay &&
    left.dayOfWeek === right.dayOfWeek &&
    left.isWeekend === right.isWeekend &&
    left.employeeDailySpendCents === right.employeeDailySpendCents &&
    left.employeeMonthlySpendCents === right.employeeMonthlySpendCents &&
    left.departmentMonthlySpendCents === right.departmentMonthlySpendCents &&
    left.employeeCategoryMonthlySpendCents === right.employeeCategoryMonthlySpendCents &&
    left.employeeTxnCount24h === right.employeeTxnCount24h &&
    left.employeeTxnCount7d === right.employeeTxnCount7d &&
    left.employeeMerchantTxnCount30d === right.employeeMerchantTxnCount30d &&
    left.duplicateCount48h === right.duplicateCount48h &&
    left.amountZscore === right.amountZscore &&
    left.isNewMerchant === right.isNewMerchant &&
    left.countryMismatch === right.countryMismatch
  );
}
