/**
 * Outcome labels for simulation, evaluation, and optimization.
 *
 * Labels are **derived at read time**, never stored. A feature row carries policy
 * inputs and the report-only risk-engine score; the label is a view over the
 * transaction's observations in the `transaction_outcomes` replica plus the
 * row's own `occurredAt`:
 *
 * - `bad` when a bad observation was made at or before the label date;
 * - `clean` when the 90-day window elapsed and no bad observation exists
 *   (`outcomeSource: "assumed_clean"` when nothing was ever observed);
 * - `unknown` while the window is still open.
 *
 * The precedence between several observations is the domain's documented rule
 * (`@spendlab/domain/labels`, `deriveLabels`): as-of, then most severe, then
 * latest of the deciding severity. This module only joins — it narrows the
 * replica's stored strings to the label vocabulary, hands the pairs to
 * `deriveLabels`, and keeps the result keyed by transaction id so every caller
 * (metrics, coverage, simulation, optimization, dashboard) reads one view.
 *
 * Labels never enter `PolicyContext` or the evaluator; `src/sim/view.ts` is the
 * only place they are attached to a response.
 */

import {
  DEFAULT_LABEL_AS_OF,
  deriveLabels,
  labelMaturedAt,
  summarizeLabels,
  type EventSource,
  type LabelSummary,
  type OutcomeEventLike,
  type OutcomeKind,
  type RowLabel,
} from "@spendlab/domain/labels";
import type { AnalyticsReader, FeatureMetaRow, FeatureRow, OutcomeRow } from "./types.js";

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

/** The observed sources the replica can hold; `assumed_clean`/`pending` are not observations. */
const OBSERVED_SOURCES: readonly EventSource[] = [
  "chargeback",
  "audit_finding",
  "manager_override",
];

const OBSERVED_OUTCOMES: readonly OutcomeKind[] = ["bad", "clean"];

function isObservedSource(value: string): value is EventSource {
  return (OBSERVED_SOURCES as readonly string[]).includes(value);
}

function isObservedOutcome(value: string): value is OutcomeKind {
  return (OBSERVED_OUTCOMES as readonly string[]).includes(value);
}

/**
 * The fields a label view needs from a row.
 *
 * Identity and occurrence time only: maturity is `occurredAt + 90 days`, and the
 * outcome lookup is keyed by the transaction id.
 */
export type LabelableRow = Pick<FeatureRow, "transactionId" | "occurredAt">;

/**
 * Narrow replica rows to label observations.
 *
 * A replica row whose stored `source`/`outcome` is outside the observation
 * vocabulary cannot decide a label; it is dropped instead of being guessed at.
 * The reader still reports the row (it is in the replica), and the derivation
 * simply never sees it.
 */
export function toOutcomeEvents(outcomes: readonly OutcomeRow[]): OutcomeEventLike[] {
  const events: OutcomeEventLike[] = [];
  for (const outcome of outcomes) {
    if (!isObservedSource(outcome.source) || !isObservedOutcome(outcome.outcome)) {
      continue;
    }
    events.push({
      transactionId: outcome.transactionId,
      source: outcome.source,
      outcome: outcome.outcome,
      riskType: outcome.riskType,
      observedAt: outcome.observedAt,
    });
  }
  return events;
}

/**
 * The label view of a set of rows at `labelAsOf`, keyed by transaction id.
 *
 * Pure: the same rows, observations, and label date always produce the same
 * labels. Observations of transactions outside `rows` are ignored by the
 * derivation, which is why a simulation over a window never sees a label from a
 * row it did not read.
 */
export function deriveLabelMap(
  rows: readonly LabelableRow[],
  outcomes: readonly OutcomeRow[],
  labelAsOf: Date,
): Map<string, RowLabel> {
  const events = toOutcomeEvents(outcomes);
  const labels = deriveLabels(rows, events, labelAsOf);
  return new Map(labels.map((label) => [label.transactionId, label]));
}

/**
 * The label view of one row at `labelAsOf`.
 *
 * Same derivation as {@link deriveLabelMap} for a single row; used by the
 * single-transaction evaluation, which reads only that transaction's outcomes.
 */
export function derivedRowLabel(
  row: LabelableRow,
  labelAsOf: Date,
  outcomes: readonly OutcomeRow[] = [],
): RowLabel {
  const [label] = deriveLabels([row], toOutcomeEvents(outcomes), labelAsOf);
  return label ?? pendingLabel(row);
}

/**
 * Load the dataset rows and their derived labels for the requested cutoff and
 * label date.
 *
 * Rejects with `DATASET_NOT_SEEDED` (propagated from `AnalyticsReader`) exactly
 * like the pre-split helper, which the simulate and optimize routes map to 422.
 * The feature rows and the outcome replica are read in parallel: neither depends
 * on the other, and the join is in memory.
 */
export async function loadLabeledRows(
  reader: AnalyticsReader,
  options: LoadLabeledRowsOptions = {},
): Promise<LabeledRows> {
  const [{ meta, rows }, outcomeRows] = await Promise.all([
    reader.loadFeatureRows({
      asOf: options.asOf,
      from: options.from,
      to: options.to,
    }),
    reader.loadOutcomeRows(),
  ]);
  const labelAsOf = resolveLabelAsOf(meta, options.labelAsOf);
  const labels = deriveLabelMap(rows, outcomeRows, labelAsOf);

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
