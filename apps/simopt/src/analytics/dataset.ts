/**
 * Dataset identity and ingest watermarks derived from ClickHouse (task 2.3;
 * outcome state in `transaction-outcomes` phase 2).
 *
 * After the store swap there is no `FeatureMeta`/`IngestState` table in
 * `db-analytics`; the analytics state is derived from ClickHouse:
 *
 * - **feature-row count, total amount, occurrence window** — one aggregate over
 *   `policy_feature_rows FINAL`, so duplicate appends (a redelivery still waiting
 *   for a merge) count once;
 * - **dataset metadata and fingerprint** — the same deterministic
 *   `datasetFingerprint` the ledger seed and the old feature pipeline used,
 *   computed from the aggregate and the `(occurredAt, transactionId)` edges of
 *   the row set;
 * - **transaction ingest watermark** — the singleton `ingest_state` row the
 *   transaction consumer writes last, read with `FINAL` so the newest write wins;
 * - **outcome replica row count** — `transaction_outcomes FINAL`, the logical
 *   outcome rows the read path derives labels from;
 * - **outcome ingest watermark** — the singleton `outcome_ingest_state` row the
 *   outcome consumer writes last, independent of the transaction watermark.
 *
 * `seed`, `labelAsOf`, and `riskEngineVersion` are feature-version constants of
 * the dataset contract (`@spendlab/domain`), not per-request state: the old
 * `FeatureMeta` stored exactly these constants, and deriving them from the same
 * module keeps the response identical without persisting a second table.
 *
 * Everything here is pure read-only SQL against the executor; the modules that
 * serve it (health, the data summary, the simulation reader) never see a
 * Postgres URL.
 */

import {
  DATASET_SEED,
  datasetFingerprint,
} from "@spendlab/domain/features";
import { DEFAULT_LABEL_AS_OF } from "@spendlab/domain/labels";
import { RISK_ENGINE_VERSION } from "@spendlab/domain/risk-engine";
import {
  INGEST_STATE_ROW_ID,
  INGEST_STATE_TABLE,
  OUTCOME_INGEST_STATE_ROW_ID,
  OUTCOME_INGEST_STATE_TABLE,
  qualifiedFeatureTable,
  qualifiedOutcomeTable,
} from "../clickhouse/ddl.js";
import type { ClickHouseAnalyticsTarget } from "../clickhouse/executor.js";
import { parseClickHouseDateTime } from "../clickhouse/mapper.js";
import { selectStateRowSql } from "../clickhouse/state.js";

/**
 * The analytics-side dataset identity, as health and the data summary report it.
 *
 * It is the ClickHouse counterpart of the old `FeatureMeta` row: same fields,
 * derived from the rows on every read instead of stored.
 */
export interface DatasetMetadata {
  featureVersion: string;
  /** Deterministic dataset fingerprint recomputed over the stored rows. */
  fingerprint: string;
  seed: number;
  /** Distinct feature rows the metadata was computed over. */
  rowCount: number;
  /** ISO 8601 occurrence time of the newest stored row; `null` when empty. */
  lastTransactionAt: string | null;
  /** ISO 8601 label as-of date of the dataset contract. */
  labelAsOf: string | null;
  riskEngineVersion: string | null;
  /** Risk-score calibration payload; `null` — it is a control-plane diagnostic. */
  calibration: unknown;
  /** ISO 8601 time of the newest write that produced the aggregate. */
  updatedAt: string;
}

/**
 * The ingest watermark, as health and the data summary report it.
 *
 * `lastProcessedEventAt` is the newest event publication time the consumer has
 * fully processed, `processedEventCount` counts applied events (a duplicate
 * delivery counts again while leaving one row), and `lastEventId` names the
 * event carrying the watermark. An empty store reports the zero state instead
 * of `null`, so consumers never special-case a missing row.
 */
export interface IngestWatermark {
  /** ISO 8601 publication time of the newest processed event. */
  lastProcessedEventAt: string | null;
  processedEventCount: number;
  lastEventId: string | null;
  /** ISO 8601 time of the last watermark write; `null` before the first batch. */
  updatedAt: string | null;
}

/** One feature version's aggregate, as the single grouped query returns it. */
export interface DatasetAggregate {
  featureVersion: string | null;
  rowCount: number;
  totalAmountCents: number;
  /** Story rows in the aggregate. */
  stories: number;
  /** First transaction id in `(occurredAt, transactionId)` order. */
  firstTransactionId: string | null;
  /** Last transaction id in `(occurredAt, transactionId)` order. */
  lastTransactionId: string | null;
  /** ISO 8601 oldest/newest occurrence; `null` when the store is empty. */
  firstAt: string | null;
  lastAt: string | null;
  /** ISO 8601 newest `created_at` of the aggregate's rows. */
  updatedAt: string | null;
}

/** The empty analytics store: a healthy service with nothing ingested yet. */
export const EMPTY_AGGREGATE: DatasetAggregate = {
  featureVersion: null,
  rowCount: 0,
  totalAmountCents: 0,
  stories: 0,
  firstTransactionId: null,
  lastTransactionId: null,
  firstAt: null,
  lastAt: null,
  updatedAt: null,
};

/**
 * The dataset aggregate.
 *
 * One query, `FINAL`, grouped by feature version. The dataset is the feature
 * version holding the newest row (ties broken by the version string): the app
 * stamps one version, and if a second is ever written the newest one is the
 * dataset the simulator should read.
 *
 * `min/max(tuple(occurred_at, transaction_id))` is the reference order's edge —
 * occurrence time first, id breaking ties — so the fingerprint edges match the
 * ledger's `ORDER BY occurredAt, id` snapshot instead of depending on which row
 * a merge happened to keep for a tied timestamp. The tuple is serialized as a
 * JSON array by `JSONEachRow`.
 */
export function selectDatasetAggregateSql(database: string): string {
  return `
SELECT feature_version,
       count() AS row_count,
       sum(amount_cents) AS total_amount_cents,
       countIf(is_story) AS stories,
       min(tuple(occurred_at, transaction_id)) AS first_key,
       max(tuple(occurred_at, transaction_id)) AS last_key,
       max(occurred_at) AS last_at,
       max(created_at) AS updated_at
  FROM ${qualifiedFeatureTable(database)} FINAL
 GROUP BY feature_version
 ORDER BY max(occurred_at) DESC, feature_version ASC
 LIMIT 1
`;
}

interface AggregateRow {
  feature_version: string;
  row_count: number | string;
  total_amount_cents: number | string;
  stories: number | string;
  first_key: [string, string];
  last_key: [string, string];
  last_at: string | null;
  updated_at: string | null;
}

/** Read the dataset aggregate from `policy_feature_rows`. */
export async function readDatasetAggregate(
  target: ClickHouseAnalyticsTarget,
): Promise<DatasetAggregate> {
  const [row] = await target.executor.query<AggregateRow>(
    selectDatasetAggregateSql(target.database),
  );
  if (row === undefined) {
    return EMPTY_AGGREGATE;
  }

  // ClickHouse returns `DateTime64` as canonical space-separated UTC text. It
  // is normalized here so every consumer downstream (health, the summary, the
  // fingerprint) works with ISO 8601 and a plain `new Date(value)` can never
  // read it as local time.
  const iso = (value: string | null): string | null =>
    value === null ? null : parseClickHouseDateTime(value).toISOString();

  return {
    featureVersion: row.feature_version,
    rowCount: Number(row.row_count),
    totalAmountCents: Number(row.total_amount_cents),
    stories: Number(row.stories),
    firstTransactionId: row.first_key?.[1] ?? null,
    lastTransactionId: row.last_key?.[1] ?? null,
    firstAt: iso(row.first_key?.[0] ?? null),
    lastAt: iso(row.last_at),
    updatedAt: iso(row.updated_at),
  };
}

/** The dataset metadata for one aggregate, or `null` for an empty store. */
export function datasetMetadataFrom(aggregate: DatasetAggregate): DatasetMetadata | null {
  if (aggregate.featureVersion === null || aggregate.rowCount === 0) {
    return null;
  }
  return {
    featureVersion: aggregate.featureVersion,
    fingerprint: datasetFingerprint({
      seed: DATASET_SEED,
      featureVersion: aggregate.featureVersion,
      rows: aggregate.rowCount,
      totalAmountCents: aggregate.totalAmountCents,
      first: aggregate.firstTransactionId,
      last: aggregate.lastTransactionId,
    }),
    seed: DATASET_SEED,
    rowCount: aggregate.rowCount,
    lastTransactionAt: aggregate.lastAt,
    labelAsOf: DEFAULT_LABEL_AS_OF.toISOString(),
    riskEngineVersion: RISK_ENGINE_VERSION,
    calibration: null,
    updatedAt: aggregate.updatedAt ?? aggregate.lastAt ?? new Date(0).toISOString(),
  };
}

/** The empty watermark of a store nothing has been applied to. */
export const EMPTY_WATERMARK: IngestWatermark = {
  lastProcessedEventAt: null,
  processedEventCount: 0,
  lastEventId: null,
  updatedAt: null,
};

/** The transaction ingest watermark, from `ingest_state`. */
export function selectIngestWatermarkSql(database: string): string {
  return selectStateRowSql(database, INGEST_STATE_TABLE);
}

/** The outcome ingest watermark, from `outcome_ingest_state`. */
export function selectOutcomeWatermarkSql(database: string): string {
  return selectStateRowSql(database, OUTCOME_INGEST_STATE_TABLE);
}

/** The logical outcome rows in the replica, deduplicated by `FINAL`. */
export function selectOutcomeRowCountSql(database: string): string {
  return `SELECT count() AS outcome_rows FROM ${qualifiedOutcomeTable(database)} FINAL`;
}

interface WatermarkRow {
  last_processed_event_at: string;
  processed_event_count: number | string;
  last_event_id: string;
  updated_at: string;
}

interface OutcomeCountRow {
  outcome_rows: number | string;
}

async function readStateWatermark(
  target: ClickHouseAnalyticsTarget,
  statement: string,
  rowId: string,
): Promise<IngestWatermark> {
  const [row] = await target.executor.query<WatermarkRow>(statement, { id: rowId });
  if (row === undefined) {
    return EMPTY_WATERMARK;
  }
  return {
    lastProcessedEventAt: parseClickHouseDateTime(row.last_processed_event_at).toISOString(),
    processedEventCount: Number(row.processed_event_count),
    lastEventId: row.last_event_id,
    updatedAt: parseClickHouseDateTime(row.updated_at).toISOString(),
  };
}

/** Read the transaction ingest watermark from `ingest_state`. */
export async function readIngestWatermark(
  target: ClickHouseAnalyticsTarget,
): Promise<IngestWatermark> {
  return readStateWatermark(
    target,
    selectIngestWatermarkSql(target.database),
    INGEST_STATE_ROW_ID,
  );
}

/** Read the independent outcome ingest watermark from `outcome_ingest_state`. */
export async function readOutcomeWatermark(
  target: ClickHouseAnalyticsTarget,
): Promise<IngestWatermark> {
  return readStateWatermark(
    target,
    selectOutcomeWatermarkSql(target.database),
    OUTCOME_INGEST_STATE_ROW_ID,
  );
}

/** Read the logical outcome row count of the replica. */
export async function readOutcomeRowCount(
  target: ClickHouseAnalyticsTarget,
): Promise<number> {
  const [row] = await target.executor.query<OutcomeCountRow>(
    selectOutcomeRowCountSql(target.database),
  );
  return Number(row?.outcome_rows ?? 0);
}
