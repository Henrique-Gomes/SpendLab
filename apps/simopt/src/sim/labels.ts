/**
 * Outcome labels for simulation, evaluation, and optimization.
 *
 * In the pre-split app labels were re-derived per request from `OutcomeEvent`
 * rows. The split removes that table: the ledger derives the label for every
 * transaction at its dataset label date (`DEFAULT_LABEL_AS_OF`) and ships it in
 * the `TransactionCreated` v1 payload, and the analytics store persists it on the
 * feature row (`riskOutcome`, `riskType`, `outcomeSource`, `labelMaturedAt`).
 * These helpers reconstruct the same `deriveLabels(rows, events, labelAsOf)`
 * view from those stored fields:
 *
 * - a row whose maturity (`occurredAt + 90 days`, or the stored
 *   `labelMaturedAt`) is **after** the requested label date is `unknown` with
 *   `riskType: "none"` and `outcomeSource: "pending"` — exactly the maturity gate
 *   `deriveLabels` applies before looking at an event;
 * - otherwise the stored label is the label.
 *
 * That is exact for the seeded dataset, where a bad outcome is observed at
 * maturity and a clean override one day after occurrence: the old derivation only
 * ever admitted a bad event at or before its maturity, so the maturity gate alone
 * reproduces it for every requested label date. Labels never enter `PolicyContext`
 * or the evaluator; `src/sim/view.ts` is the only place they are attached to a
 * response.
 */

import {
  DEFAULT_LABEL_AS_OF,
  OUTCOME_SOURCES,
  labelMaturedAt,
  summarizeLabels,
  type LabelSummary,
  type OutcomeSource,
  type RiskOutcome,
  type RowLabel,
} from "@spendlab/domain/labels";
import type { AnalyticsReader, FeatureMetaRow, FeatureRow } from "./types.js";

/** Feature rows plus their derived label view for one label date. */
export interface LabeledRows {
  meta: FeatureMetaRow;
  rows: FeatureRow[];
  /** One label per row, keyed by `transactionId`. */
  labels: Map<string, RowLabel>;
  labelSummary: LabelSummary;
  /** The label date the view was computed for. */
  labelAsOf: Date;
}

export interface LoadLabeledRowsOptions {
  /** Occurrence-time cutoff; defaults to the dataset's last transaction. */
  asOf?: Date;
  /** Inclusive lower bound on `occurredAt`. */
  from?: Date;
  /** Inclusive upper bound on `occurredAt`; capped at `asOf`. */
  to?: Date;
  /** Label date; defaults to `FeatureMeta.labelAsOf`, then `2026-02-28`. */
  labelAsOf?: Date;
}

/** The label date for a request: explicit, then the dataset's, then the default. */
export function resolveLabelAsOf(meta: FeatureMetaRow, requested?: Date): Date {
  return requested ?? meta.labelAsOf ?? DEFAULT_LABEL_AS_OF;
}

/**
 * The stored fields the label gate reads.
 *
 * A full `FeatureRow` satisfies it; so does a projection that only selected the
 * label columns (the dashboard's story sample in `src/analytics/stats.ts`), which
 * keeps the maturity rule in one place instead of a second copy of the 90-day
 * window.
 */
export type StoredLabelSource = Pick<
  FeatureRow,
  "transactionId" | "occurredAt" | "labelMaturedAt" | "riskOutcome" | "riskType" | "outcomeSource"
>;

function normalizeRiskOutcome(value: string): RiskOutcome {
  return value === "bad" || value === "clean" ? value : "unknown";
}

function normalizeOutcomeSource(value: string): OutcomeSource {
  return (OUTCOME_SOURCES as readonly string[]).includes(value)
    ? (value as OutcomeSource)
    : "pending";
}

/**
 * The label view of one stored row at `labelAsOf` (see the module comment).
 *
 * `labelMaturedAt` is computed from `occurredAt` when the payload carried none, so
 * the response always names the maturity the gate used.
 */
export function storedRowLabel(row: StoredLabelSource, labelAsOf: Date): RowLabel {
  const maturedAt = row.labelMaturedAt ?? labelMaturedAt(row.occurredAt);
  if (maturedAt.getTime() > labelAsOf.getTime()) {
    return {
      transactionId: row.transactionId,
      riskOutcome: "unknown",
      riskType: "none",
      outcomeSource: "pending",
      labelMaturedAt: maturedAt,
    };
  }

  return {
    transactionId: row.transactionId,
    riskOutcome: normalizeRiskOutcome(row.riskOutcome),
    riskType: row.riskType ?? "none",
    outcomeSource: normalizeOutcomeSource(row.outcomeSource),
    labelMaturedAt: maturedAt,
  };
}

/** The label view for every row, keyed by transaction id. */
export function labelRows(
  rows: readonly FeatureRow[],
  labelAsOf: Date,
): Map<string, RowLabel> {
  return new Map(rows.map((row) => [row.transactionId, storedRowLabel(row, labelAsOf)]));
}

/**
 * Load the dataset rows and their labels for the requested cutoff and label date.
 *
 * Rejects with `DATASET_NOT_SEEDED` (propagated from `AnalyticsReader`) exactly
 * like the pre-split helper, which the simulate and optimize routes map to 422.
 */
export async function loadLabeledRows(
  reader: AnalyticsReader,
  options: LoadLabeledRowsOptions = {},
): Promise<LabeledRows> {
  const { meta, rows } = await reader.loadFeatureRows({
    asOf: options.asOf,
    from: options.from,
    to: options.to,
  });
  const labelAsOf = resolveLabelAsOf(meta, options.labelAsOf);
  const labels = labelRows(rows, labelAsOf);

  return {
    meta,
    rows,
    labels,
    labelSummary: summarizeLabels([...labels.values()]),
    labelAsOf,
  };
}

/** The `unknown`/`pending` label of a row with no stored outcome. */
export function pendingLabel(row: FeatureRow): RowLabel {
  return {
    transactionId: row.transactionId,
    riskOutcome: "unknown",
    riskType: "none",
    outcomeSource: "pending",
    labelMaturedAt: labelMaturedAt(row.occurredAt),
  };
}
