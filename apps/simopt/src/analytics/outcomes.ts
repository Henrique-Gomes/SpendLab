/**
 * Read-only access to the `transaction_outcomes` replica (`transaction-outcomes`
 * phase 3).
 *
 * The label view is derived at read time, never stored: the analytics reader
 * loads the feature rows and this module loads the observations for them, and
 * `src/sim/labels.ts` joins the two by transaction id. The replica is a
 * `ReplacingMergeTree(received_at)` ordered by `(transaction_id, outcome_id)`, so
 * every query here uses `FINAL` — a redelivered `OutcomeObserved` event leaves a
 * second physical row until a background merge collapses it, and only `FINAL`
 * reads one logical observation.
 *
 * Two shapes are exposed:
 *
 * - {@link readReplicaOutcomes} — the observations themselves, for the label
 *   derivation (bad/clean, source, risk type, observed time);
 * - {@link readLabelInputs} — one row's identity and occurrence time per feature
 *   row, which is all {@link deriveLabels} needs to decide maturity.
 *
 * No outcome read is filtered by feature version: an outcome belongs to a
 * transaction, not to a dataset version. The join in `src/sim/labels.ts` decides
 * which observations matter for the rows of the read.
 */

import { qualifiedFeatureTable, qualifiedOutcomeTable } from "../clickhouse/ddl.js";
import type { ClickHouseAnalyticsTarget } from "../clickhouse/executor.js";
import {
  fromClickHouseOutcomeRow,
  parseClickHouseDateTime,
  type ClickHouseStoredOutcomeRow,
} from "../clickhouse/mapper.js";
import type { LabelRowInput } from "@spendlab/domain/labels";

/** One observation of the replica, in the service's camelCase shape. */
export interface ReplicaOutcome {
  /** Replica identity: a redelivery of the same observation collapses by this id. */
  outcomeId: string;
  transactionId: string;
  /** Provenance (`chargeback`, `audit_finding`, `manager_override`). */
  source: string;
  /** Observed classification (`bad`/`clean`). */
  outcome: string;
  riskType: string;
  observedAt: Date;
  amountCents: number | null;
}

/** Column list of an outcome read: the observation columns, never `received_at`. */
const OUTCOME_READ_COLUMNS = [
  "outcome_id",
  "transaction_id",
  "source",
  "outcome",
  "risk_type",
  "observed_at",
  "amount_cents",
].join(",\n       ");

/** Every logical observation of the replica, deduplicated by `FINAL`. */
export function selectReplicaOutcomesSql(database: string): string {
  return `
SELECT ${OUTCOME_READ_COLUMNS}
  FROM ${qualifiedOutcomeTable(database)} FINAL
 ORDER BY transaction_id ASC, outcome_id ASC
`;
}

/** The observations of the named transactions, deduplicated by `FINAL`. */
export function selectReplicaOutcomesForSql(database: string): string {
  return `
SELECT ${OUTCOME_READ_COLUMNS}
  FROM ${qualifiedOutcomeTable(database)} FINAL
 WHERE transaction_id IN {transactionIds:Array(String)}
 ORDER BY transaction_id ASC, outcome_id ASC
`;
}

/**
 * The dataset's label inputs: one `(transactionId, occurredAt)` pair per feature
 * row of the version.
 *
 * This is the minimum a label derivation needs to decide maturity, so the data
 * summary's coverage does not read (or transfer) 30,010 full feature rows.
 */
export function selectLabelInputsSql(database: string): string {
  return `
SELECT transaction_id,
       occurred_at
  FROM ${qualifiedFeatureTable(database)} FINAL
 WHERE feature_version = {featureVersion:String}
 ORDER BY occurred_at ASC, transaction_id ASC
`;
}

/** Map a stored replica row into the read shape. */
export function toReplicaOutcome(row: ClickHouseStoredOutcomeRow): ReplicaOutcome {
  const mapped = fromClickHouseOutcomeRow(row);
  return {
    outcomeId: mapped.outcomeId,
    transactionId: mapped.transactionId,
    source: mapped.source,
    outcome: mapped.outcome,
    riskType: mapped.riskType,
    observedAt: mapped.observedAt,
    amountCents: mapped.amountCents,
  };
}

/** Group observations by transaction id, preserving the query order per group. */
export function outcomesByTransaction(
  rows: readonly ReplicaOutcome[],
): Map<string, ReplicaOutcome[]> {
  const grouped = new Map<string, ReplicaOutcome[]>();
  for (const row of rows) {
    const group = grouped.get(row.transactionId);
    if (group === undefined) {
      grouped.set(row.transactionId, [row]);
    } else {
      group.push(row);
    }
  }
  return grouped;
}

export interface ReplicaOutcomeQuery {
  /** Restrict the read to these transactions; omitted means the whole replica. */
  transactionIds?: readonly string[];
}

/**
 * Read the replica.
 *
 * The whole replica is bounded by the dataset (one observation per risky
 * transaction and one per overridden allow, ~20k rows for the seeded 30k), so a
 * simulation or optimization reads it once and joins in memory. The
 * single-transaction read narrows it by `transactionIds`.
 */
export async function readReplicaOutcomes(
  target: ClickHouseAnalyticsTarget,
  query: ReplicaOutcomeQuery = {},
): Promise<ReplicaOutcome[]> {
  const transactionIds = query.transactionIds;
  if (transactionIds !== undefined && transactionIds.length === 0) {
    return [];
  }

  const rows =
    transactionIds === undefined
      ? await target.executor.query<ClickHouseStoredOutcomeRow>(
          selectReplicaOutcomesSql(target.database),
        )
      : await target.executor.query<ClickHouseStoredOutcomeRow>(
          selectReplicaOutcomesForSql(target.database),
          { transactionIds: [...transactionIds] },
        );
  return rows.map(toReplicaOutcome);
}

interface LabelInputRow {
  transaction_id: string;
  occurred_at: string;
}

/** Read the label inputs of one feature version. */
export async function readLabelInputs(
  target: ClickHouseAnalyticsTarget,
  featureVersion: string,
): Promise<LabelRowInput[]> {
  const rows = await target.executor.query<LabelInputRow>(
    selectLabelInputsSql(target.database),
    { featureVersion },
  );
  return rows.map((row) => ({
    transactionId: row.transaction_id,
    occurredAt: parseClickHouseDateTime(row.occurred_at),
  }));
}
