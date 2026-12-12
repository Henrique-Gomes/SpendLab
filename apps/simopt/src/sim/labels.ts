/**
 * Outcome labels for simulation, evaluation, and optimization.
 *
 * **Temporary phase-2 behavior.** Before `transaction-outcomes`, the label for a
 * transaction was stored on its feature row (`riskOutcome`, `riskType`,
 * `outcomeSource`, `labelMaturedAt`). Phase 2 removed those columns: labels are
 * now a read-time view over the `transaction_outcomes` replica, and the shared
 * derivation (join by transaction, apply `labelAsOf` and the 90-day maturity
 * rule) is phase 3. Until it lands, every row is reported as
 * `unknown`/`none`/`pending` with its maturity date (`occurredAt + 90 days`), so:
 *
 * - the response shape is unchanged and the evaluator stays label-blind;
 * - label-dependent metrics are honestly zero (`badApprovals`,
 *   `falseRejections`, coverage), while decision-mix metrics (review/deny/cost)
 *   are unaffected;
 * - the optimizer reports insufficient labeled data instead of optimizing
 *   against fabricated labels.
 *
 * Phase 3 replaces {@link derivedRowLabel} with the outcome join; every caller
 * (metrics, coverage, simulation, optimization, dashboard) already goes through
 * this module, so there is exactly one place to change.
 *
 * Labels never enter `PolicyContext` or the evaluator; `src/sim/view.ts` is the
 * only place they are attached to a response.
 */

import {
  DEFAULT_LABEL_AS_OF,
  labelMaturedAt,
  summarizeLabels,
  type LabelSummary,
  type RowLabel,
} from "@spendlab/domain/labels";
import type { AnalyticsReader, FeatureMetaRow, FeatureRow } from "./types.js";

/** Feature rows plus their label view for one label date. */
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
 * The fields a label view needs from a row.
 *
 * Phase 2 needs only identity and occurrence time; phase 3 adds the outcome
 * lookup, which is keyed by the same transaction id.
 */
export type LabelableRow = Pick<FeatureRow, "transactionId" | "occurredAt">;

/**
 * The label view of one row at `labelAsOf`.
 *
 * **Temporary (phase 2):** every row is `unknown` with its maturity date, because
 * the stored labels are gone and the outcome-based derivation arrives in phase 3.
 * `labelAsOf` is part of the signature (and the contract) but cannot change the
 * outcome until that derivation exists.
 */
export function derivedRowLabel(row: LabelableRow, labelAsOf: Date): RowLabel {
  // Phase 3 will gate the outcome selection on `labelAsOf`; phase 2 accepts it to
  // keep the call contract intact, so it is referenced rather than omitted.
  void labelAsOf;
  return {
    transactionId: row.transactionId,
    riskOutcome: "unknown",
    riskType: "none",
    outcomeSource: "pending",
    labelMaturedAt: labelMaturedAt(row.occurredAt),
  };
}

/** The label view for every row, keyed by transaction id. */
export function labelRows(
  rows: readonly LabelableRow[],
  labelAsOf: Date,
): Map<string, RowLabel> {
  return new Map(rows.map((row) => [row.transactionId, derivedRowLabel(row, labelAsOf)]));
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

/** The `unknown`/`pending` label of a row with no outcome observation. */
export function pendingLabel(row: LabelableRow): RowLabel {
  return {
    transactionId: row.transactionId,
    riskOutcome: "unknown",
    riskType: "none",
    outcomeSource: "pending",
    labelMaturedAt: labelMaturedAt(row.occurredAt),
  };
}
