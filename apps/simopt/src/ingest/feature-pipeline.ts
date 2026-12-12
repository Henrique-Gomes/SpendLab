/**
 * The deterministic feature pipeline for the analytics store (tasks 4.4 and 2.1).
 *
 * It is unchanged by the ClickHouse swap: the ClickHouse writer calls the same
 * planner (`src/ingest/clickhouse-store.ts`), so the reference computation — not
 * the storage engine — decides every computed column.
 *
 * After the consumer has upserted a micro-batch's *payload* columns, this module
 * recomputes every computed feature column of the feature version from the rows
 * that are now persisted, in the reference order (`occurredAt`, then
 * `transactionId`). That design is deliberate:
 *
 * - **Delivery order stops mattering.** The recompute always starts from the
 *   persisted state and re-derives the history-dependent features with the
 *   reference algorithm (`@spendlab/domain/features`), so a batch that arrives
 *   out of order — or a backlog drained in queue order — lands on exactly the
 *   rows a single ordered pass would produce.
 * - **Parity is a property, not a coincidence.** A caught-up store recomputes
 *   the same rows from the same algorithm the ledger seed uses for its
 *   in-memory reference, so the analytics rows equal the reference rows field by
 *   field.
 * - **Only changed rows are written.** The recompute reads the stored computed
 *   columns and updates just the rows whose values moved. During a drain that is
 *   the new rows plus the neighbours inside their spend/velocity/duplicate
 *   windows, not the whole store.
 *
 * Cost: one read of every row of the feature version per micro-batch
 * (`O(N)` rows, 23 narrow columns) and one reference-algorithm pass over them
 * (`O(N × H)`, H = per-employee history length; ~10^7 comparisons for the
 * 30,010-row seed, well under a second). With a batch size of `B` a full drain
 * therefore costs `O(N² / B)` row computations, which is why the drain seam is
 * expected to use large batches; the default 100-row micro-batch is tuned for
 * steady-state arrival, not for loading 30k rows.
 *
 * What the pipeline deliberately does not do:
 *
 * - it never derives labels or risk scores. Those arrive in the event payload
 *   (`riskOutcome`, `riskType`, `outcomeSource`, `labelMaturedAt`, `riskScore`,
 *   `riskEngineVersion`, `riskScoreAsOf`) and the recompute leaves them
 *   untouched. A policy or evaluator input never feeds back into a stored label;
 * - it does not retry, queue, or schedule itself. It is called inside the
 *   consumer's batch transaction, so a failure rolls the batch back and leaves
 *   it recoverable with the watermark behind (visible lag).
 */

import {
  DATASET_SEED,
  computeFeatureRows,
  datasetFingerprint,
  featuresEqual,
  type ComputedFeatureRow,
  type ComputedFeatures,
  type FeatureComputationInput,
} from "@spendlab/domain/features";
import { DEFAULT_LABEL_AS_OF } from "@spendlab/domain/labels";
import { RISK_ENGINE_VERSION } from "@spendlab/domain/risk-engine";

/** Id of the singleton dataset-metadata row the pipeline maintains. */
export const FEATURE_META_ID = "current";

/**
 * A persisted row as the recompute reads it: the computation inputs plus the
 * computed columns currently stored, so unchanged rows can be skipped.
 */
export interface StoredFeatureRow extends FeatureComputationInput {
  stored: ComputedFeatures;
}

/** One row whose computed columns must be rewritten. */
export interface FeatureUpdate {
  transactionId: string;
  features: ComputedFeatures;
}

/**
 * Dataset metadata derived from the persisted rows.
 *
 * It is the analytics-side counterpart of the ledger's seed metadata: same
 * feature version, same deterministic fingerprint, same seed. `calibration` is
 * not part of it — risk-score calibration is a control-plane diagnostic that
 * needs the policy configuration, and the feature pipeline must not evaluate
 * policy.
 */
export interface DatasetMetaPlan {
  featureVersion: string;
  fingerprint: string;
  seed: number;
  rowCount: number;
  lastTransactionAt: Date | null;
  labelAsOf: Date;
  riskEngineVersion: string;
}

/** Everything one recompute decided. */
export interface FeatureRecomputePlan {
  featureVersion: string;
  /** Rows whose computed columns differ from what is stored. */
  updates: FeatureUpdate[];
  /**
   * Every row of the feature version with its reference-computed columns, in
   * occurrence order.
   *
   * The ClickHouse writer (task 2.1) appends this whole set and relies on
   * `ReplacingMergeTree` + `FINAL` to collapse the copies, so a batch must be
   * able to name the computed state of every row, not only the changed ones.
   */
  computed: ComputedFeatureRow[];
  /** Distinct rows in the feature version after the batch. */
  rowCount: number;
  totalAmountCents: number;
  meta: DatasetMetaPlan;
}

/**
 * Plan the recompute for one feature version.
 *
 * Pure: the caller reads the rows, this decides what to write. The returned
 * `updates` are empty when the store already matches the reference computation,
 * which is what makes a duplicate delivery a no-op for the feature columns.
 */
export function planFeatureRecompute(
  featureVersion: string,
  stored: readonly StoredFeatureRow[],
): FeatureRecomputePlan {
  const computed = computeFeatureRows(stored);
  const byTransactionId = new Map(stored.map((row) => [row.transactionId, row]));

  const updates: FeatureUpdate[] = [];
  let totalAmountCents = 0;
  for (const row of stored) {
    totalAmountCents += row.amountCents;
  }
  for (const { transactionId, features } of computed) {
    const row = byTransactionId.get(transactionId);
    if (row === undefined || featuresEqual(features, row.stored)) {
      continue;
    }
    updates.push({ transactionId, features });
  }

  // `computeFeatureRows` returns occurrence order, so the edges are the dataset
  // window edges the fingerprint hashes and the last row carries the newest
  // occurrence time.
  const first = computed[0];
  const last = computed[computed.length - 1];
  const lastOccurredAt = last === undefined ? undefined : byTransactionId.get(last.transactionId);

  return {
    featureVersion,
    updates,
    computed,
    rowCount: computed.length,
    totalAmountCents,
    meta: {
      featureVersion,
      fingerprint: datasetFingerprint({
        seed: DATASET_SEED,
        featureVersion,
        rows: computed.length,
        totalAmountCents,
        first: first?.transactionId ?? null,
        last: last?.transactionId ?? null,
      }),
      seed: DATASET_SEED,
      rowCount: computed.length,
      lastTransactionAt: lastOccurredAt?.occurredAt ?? null,
      labelAsOf: DEFAULT_LABEL_AS_OF,
      riskEngineVersion: RISK_ENGINE_VERSION,
    },
  };
}
