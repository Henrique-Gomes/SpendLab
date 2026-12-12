/**
 * ClickHouse persistence for the `OutcomeObserved` consumer (`transaction-outcomes`
 * phase 2).
 *
 * The replica is append-only and derived from the ledger's authoritative
 * `transaction_outcomes` table. One `applyOutcomes` call:
 *
 * 1. **Appends the outcome rows** to `transaction_outcomes` in chunks. The table
 *    is a `ReplacingMergeTree(received_at)` ordered by
 *    `(transaction_id, outcome_id)`, so a redelivered observation collapses to
 *    one logical row under `FINAL`; duplicate ids inside one batch are also
 *    deduplicated in memory, so a single append cannot write the same row twice.
 * 2. **Writes the independent outcome watermark** to `outcome_ingest_state`
 *    last, so a failure before it leaves the outcome watermark behind and
 *    outcome lag visible. The transaction watermark (`ingest_state`) is never
 *    touched here.
 *
 * What this store intentionally does not do:
 *
 * - no retry, outbox, DLQ, or backoff. A failed batch throws; the consumer fails
 *   its jobs (`retryLimit: 0`) and keeps going. Loss is accepted, and the
 *   Postgres source can rebuild the replica;
 * - no feature-row update and no label derivation. An outcome is an observation,
 *   not a policy feature: it never rewrites a feature row, and the label view is
 *   derived at read time from the replica (`src/sim/labels.ts`);
 * - no cross-table transaction. ClickHouse has none; the replica is derived.
 */

import { createClickHouseConnection } from "../clickhouse/client.js";
import {
  OUTCOME_COLUMNS,
  OUTCOME_INGEST_STATE_ROW_ID,
  OUTCOME_INGEST_STATE_TABLE,
  qualifiedOutcomeTable,
} from "../clickhouse/ddl.js";
import {
  createClickHouseQueryExecutor,
  type ClickHouseQueryExecutor,
} from "../clickhouse/executor.js";
import { toClickHouseOutcomeRow, type ClickHouseOutcomeRow } from "../clickhouse/mapper.js";
import { CLICKHOUSE_URL_VAR, type ClickHouseSettings } from "../clickhouse/settings.js";
import { writeIngestState } from "../clickhouse/state.js";
import type { OutcomeRowInput } from "./outcome-event.js";
import type { FeatureStoreLogger, IngestProgress } from "./store.js";

/** Outcome rows per `INSERT`; the outcome stream is small, this only bounds one request. */
export const OUTCOME_INSERT_CHUNK_SIZE = 5_000;

/** Column list of an outcome read: the write columns, never `received_at`. */
export const OUTCOME_COLUMN_LIST = OUTCOME_COLUMNS.map((column) => column.name).join(",\n       ");

/** Read every replica row, deduplicated by `FINAL` (the read path and parity use this). */
export function selectOutcomeRowsSql(database: string): string {
  return `
SELECT ${OUTCOME_COLUMN_LIST}
  FROM ${qualifiedOutcomeTable(database)} FINAL
`;
}

/** The persistence seam the outcome consumer depends on. */
export interface OutcomeStore {
  /** False when no ClickHouse URL is configured; the consumer stays off. */
  readonly configured: boolean;
  /** Environment variable that configures the store (`CLICKHOUSE_URL`). */
  readonly envVar: string;
  /**
   * Append one micro-batch and advance the outcome watermark. Throwing leaves
   * the watermark behind, so outcome lag stays visible.
   */
  applyOutcomes(rows: readonly OutcomeRowInput[], progress: IngestProgress): Promise<void>;
  close(): Promise<void>;
}

export interface ClickHouseOutcomeStoreOptions {
  /** `CLICKHOUSE_URL`/database/user/password; `url: undefined` disables the store. */
  settings: ClickHouseSettings;
  logger?: FeatureStoreLogger;
  /** Rows per insert; defaults to {@link OUTCOME_INSERT_CHUNK_SIZE}. */
  insertChunkSize?: number;
  /** Test seam: a scripted executor; defaults to a live client on `settings`. */
  executor?: ClickHouseQueryExecutor;
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

/** One logical row per outcome id: a redelivery inside a batch writes once. */
function dedupeById(rows: readonly OutcomeRowInput[]): OutcomeRowInput[] {
  const byId = new Map<string, OutcomeRowInput>();
  for (const row of rows) {
    byId.set(row.outcomeId, row);
  }
  return [...byId.values()];
}

/**
 * Create the ClickHouse-backed outcome store.
 *
 * Nothing connects until the first `applyOutcomes`, so a service without a
 * ClickHouse URL still boots and reports the store down through `/health`
 * instead of failing to start.
 */
export function createClickHouseOutcomeStore(
  options: ClickHouseOutcomeStoreOptions,
): OutcomeStore {
  const { settings, logger } = options;
  const insertChunkSize = options.insertChunkSize ?? OUTCOME_INSERT_CHUNK_SIZE;
  const connection = options.executor === undefined
    ? createClickHouseConnection(settings, { application: "spendlab-simopt-outcome-ingest" })
    : undefined;
  const injected = options.executor;

  function executor(): ClickHouseQueryExecutor {
    if (injected !== undefined) {
      return injected;
    }
    return createClickHouseQueryExecutor(connection!.get());
  }

  async function applyOutcomes(
    rows: readonly OutcomeRowInput[],
    progress: IngestProgress,
  ): Promise<void> {
    if (rows.length === 0) {
      return;
    }

    const unique = dedupeById(rows);
    const mapped: ClickHouseOutcomeRow[] = unique.map(toClickHouseOutcomeRow);
    for (const chunk of chunks(mapped, insertChunkSize)) {
      await executor().insert(
        qualifiedOutcomeTable(settings.database),
        chunk as unknown as Record<string, unknown>[],
      );
    }

    // Written last: a failure before this leaves the outcome watermark behind,
    // which is the lag health/data summary report.
    await writeIngestState(
      executor(),
      settings.database,
      OUTCOME_INGEST_STATE_TABLE,
      OUTCOME_INGEST_STATE_ROW_ID,
      progress,
    );

    logger?.debug?.(
      {
        received: rows.length,
        appended: unique.length,
        processedEventCount: progress.processedCount,
      },
      "outcome batch appended to the ClickHouse replica",
    );
  }

  async function close(): Promise<void> {
    await connection?.close();
  }

  return {
    configured:
      injected !== undefined ||
      (settings.url !== undefined && settings.url.length > 0),
    envVar: CLICKHOUSE_URL_VAR,
    applyOutcomes,
    close,
  };
}
