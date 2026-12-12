/**
 * The pipeline state health and the data summary report (task 4.5; outcome
 * state in `transaction-outcomes` phase 2).
 *
 * Both endpoints answer "how far behind is analytics" the same way, so the body
 * is assembled once, here, and the routes only decide status codes.
 *
 * ## Lag definition
 *
 *     lag        = max(0, ledger transactions − analytics feature rows)
 *     outcomeLag = max(0, ledger outcomes     − analytics outcome rows)
 *
 * The two are independent: transactions flow through `TransactionCreated` and
 * `ingest_state`, outcomes through `OutcomeObserved` and `outcome_ingest_state`.
 * Either stream can be behind without the other. The definition is deliberately
 * *not* the `processedEventCount`, and not a queue depth:
 *
 * - `processedEventCount` counts applied events, so a duplicate delivery counts
 *   twice while leaving one row. A redelivered event would make the counter
 *   exceed the ledger count and the pipeline look "ahead"; the row count is
 *   idempotent by construction (one live row per `transactionId`).
 * - Queue depth is transport state, not pipeline state: a job that is being
 *   processed, a failed job (`retryLimit: 0`, terminal), and a job that was never
 *   published are indistinguishable from the queue side, and the consumer reads
 *   `db-queue` only for queue operations anyway.
 *
 * Consequences, all intended:
 *
 * - publishing events without draining them shows a positive lag;
 * - a complete drain shows zero, because the feature-row count then equals the
 *   ledger transaction count;
 * - a lost event is a permanent, visible lag (the spec's "loss leaves a gap");
 * - analytics ahead of the ledger — mid-reset, when the ledger was truncated and
 *   analytics was not, or after a ledger replaced by a smaller dataset — clamps
 *   to zero instead of reporting a negative lag. The two counts stay in the body,
 *   so the surplus is visible without a negative number;
 * - when the ledger is unknown (unset `LEDGER_URL`, refused connection, timeout,
 *   non-200), both lags are `null`. They are never zero: an unknown ledger means
 *   lag is unmeasured, and reporting zero would claim a caught-up pipeline we
 *   cannot see.
 */

import type {
  AnalyticsStats,
  AnalyticsTotals,
  DatasetMetadata,
  IngestWatermark,
} from "../analytics/stats.js";
import {
  LEDGER_STATUS_UNKNOWN,
  LEDGER_STATUS_UP,
  type LedgerRead,
  type LedgerTotals,
} from "../ledger/client.js";

/**
 * The ledger totals as reported by health and the summary.
 *
 * One flat shape for both outcomes so consumers (the data screen, the golden
 * path) can read it without a union: `status` says whether the ledger answered,
 * and every total is `null` when it did not. `error` carries the reason when
 * `status` is `unknown`.
 */
export interface LedgerBody {
  status: typeof LEDGER_STATUS_UP | typeof LEDGER_STATUS_UNKNOWN;
  /** Committed ledger transactions; `null` when the ledger is unknown. */
  transactions: number | null;
  /** Append-only source outcomes in `transaction_outcomes`; `null` when unknown. */
  outcomes: number | null;
  employees: number | null;
  merchants: number | null;
  departments: number | null;
  totalAmountCents: number | null;
  /** ISO 8601 newest ledger transaction; `null` when unknown or the ledger is empty. */
  lastTransactionAt: string | null;
  /** `LedgerMeta` seed identity; `null` when unknown or never seeded. */
  seed: number | null;
  featureVersion: string | null;
  fingerprint: string | null;
  rowCount: number | null;
  seededAt: string | null;
  /** Why the ledger could not be read; present only when `status` is `unknown`. */
  error?: string;
}

/** The analytics + ledger state both endpoints share. */
export interface PipelineState {
  /** `FeatureMeta`; `null` until the first batch is applied. */
  dataset: DatasetMetadata | null;
  /** Transaction ingest watermark and counters. */
  ingest: IngestWatermark;
  /** Outcome ingest watermark and counters; independent of `ingest`. */
  outcomeIngest: IngestWatermark;
  /** Rows in `PolicyFeatureRow` (one live row per delivered transaction). */
  featureRows: number;
  /** Rows in the `transaction_outcomes` replica after `FINAL`. */
  outcomeRows: number;
  /** Analytics transaction totals: count, amount, window, story count. */
  transactions: AnalyticsTotals;
  /** Ledger totals, or the reason they are unknown. */
  ledger: LedgerBody;
  /** Undrained transaction events; `null` when the ledger is unknown. */
  lag: number | null;
  /** Unreplicated outcome observations; `null` when the ledger is unknown. */
  outcomeLag: number | null;
}

/**
 * Lag in transactions (see the module comment).
 *
 * Negative differences clamp to zero: analytics can legitimately hold rows the
 * current ledger does not (a truncated ledger, a reset in progress), and a
 * negative lag has no meaning.
 */
export function computeLag(ledgerTransactions: number, featureRows: number): number {
  return Math.max(0, ledgerTransactions - featureRows);
}

function ledgerBodyFrom(totals: LedgerTotals): LedgerBody {
  return {
    status: LEDGER_STATUS_UP,
    transactions: totals.transactions,
    outcomes: totals.outcomes,
    employees: totals.employees,
    merchants: totals.merchants,
    departments: totals.departments,
    totalAmountCents: totals.totalAmountCents,
    lastTransactionAt: totals.lastTransactionAt,
    seed: totals.seed,
    featureVersion: totals.featureVersion,
    fingerprint: totals.fingerprint,
    rowCount: totals.rowCount,
    seededAt: totals.seededAt,
  };
}

/** An all-`null` ledger block naming why the totals could not be read. */
export function unknownLedger(error: string): LedgerBody {
  return {
    status: LEDGER_STATUS_UNKNOWN,
    transactions: null,
    outcomes: null,
    employees: null,
    merchants: null,
    departments: null,
    totalAmountCents: null,
    lastTransactionAt: null,
    seed: null,
    featureVersion: null,
    fingerprint: null,
    rowCount: null,
    seededAt: null,
    error,
  };
}

/** The ledger block for one read result. */
export function ledgerBody(ledger: LedgerRead): LedgerBody {
  return ledger.status === LEDGER_STATUS_UP ? ledgerBodyFrom(ledger.totals) : unknownLedger(ledger.error);
}

/** Combine the analytics stats and the ledger read into the reported state. */
export function pipelineState(stats: AnalyticsStats, ledger: LedgerRead): PipelineState {
  const ledgerRead = ledgerBody(ledger);
  return {
    dataset: stats.dataset,
    ingest: stats.ingest,
    outcomeIngest: stats.outcomeIngest,
    featureRows: stats.featureRows,
    outcomeRows: stats.outcomeRows,
    transactions: stats.transactions,
    ledger: ledgerRead,
    lag:
      ledger.status === LEDGER_STATUS_UP
        ? computeLag(ledger.totals.transactions, stats.featureRows)
        : null,
    outcomeLag:
      ledger.status === LEDGER_STATUS_UP
        ? computeLag(ledger.totals.outcomes, stats.outcomeRows)
        : null,
  };
}
