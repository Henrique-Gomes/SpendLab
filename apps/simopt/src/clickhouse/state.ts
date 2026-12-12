/**
 * The singleton ingest-watermark row shared by the transaction and outcome
 * consumers (`transaction-outcomes` phase 2).
 *
 * Both pipelines need the same three facts — the newest processed event
 * publication time, how many events were applied, and which event carried the
 * watermark — and both tables have the same shape:
 *
 * - `ingest_state`, written by the `TransactionCreated` consumer;
 * - `outcome_ingest_state`, written by the `OutcomeObserved` consumer.
 *
 * The tables are separate so the two watermarks are independent: a stalled or
 * lost outcome event must be visible as outcome lag without moving (or hiding
 * behind) the transaction watermark. This module owns the row SQL, the monotonic
 * merge rule, and the insert, so the two stores cannot drift.
 *
 * The write is last in a batch: a failure before it leaves the watermark behind,
 * which is exactly the lag the health and data endpoints report.
 */

import { assertDatabaseIdentifier } from "./ddl.js";
import type { ClickHouseQueryExecutor } from "./executor.js";
import { formatClickHouseDateTime } from "./mapper.js";
import type { IngestProgress } from "../ingest/store.js";

/** A stored state row, as the read returns it (the singleton `id` is implied). */
export interface IngestStateRow {
  last_processed_event_at: string;
  processed_event_count: number | string;
  last_event_id: string;
  updated_at: string;
}

/** A state row ready to append; the `id` is the singleton key. */
export interface IngestStateWriteRow extends IngestStateRow {
  id: string;
}

/**
 * `SELECT` the singleton row of one state table.
 *
 * The table name is always one of the module constants in `./ddl.ts`, never
 * caller input; the identifier is validated anyway so the statement can never be
 * built from an arbitrary string.
 */
export function selectStateRowSql(database: string, table: string): string {
  return `
SELECT last_processed_event_at,
       processed_event_count,
       last_event_id,
       updated_at
  FROM ${assertDatabaseIdentifier(database)}.${table} FINAL
 WHERE id = {id:String}
`;
}

/** Read the singleton state row, or `null` before the first batch. */
export async function readIngestState(
  executor: ClickHouseQueryExecutor,
  database: string,
  table: string,
  rowId: string,
): Promise<IngestStateRow | null> {
  const [row] = await executor.query<IngestStateRow>(selectStateRowSql(database, table), {
    id: rowId,
  });
  return row ?? null;
}

/**
 * Next watermark row for one batch.
 *
 * Same monotonic contract the original `IngestState` upsert had: the watermark
 * keeps the newest publication time, the counter only adds, and `lastEventId`
 * moves together with the watermark (a tie goes to the newer batch).
 */
export function advanceIngestState(
  current: IngestStateRow | null,
  progress: IngestProgress,
  rowId: string,
  now: Date = new Date(),
): IngestStateWriteRow {
  const currentAt =
    current === null
      ? undefined
      : new Date(`${current.last_processed_event_at.replace(" ", "T")}Z`);
  const currentCount = current === null ? 0 : Number(current.processed_event_count);

  const advances =
    currentAt === undefined || progress.lastProcessedEventAt.getTime() >= currentAt.getTime();
  const nextAt =
    advances || currentAt === undefined ? progress.lastProcessedEventAt : currentAt;
  const nextEventId =
    advances || current === null ? progress.lastEventId : current.last_event_id;

  return {
    // The singleton key is written explicitly: ClickHouse fills a missing
    // column with its type default (`''`), which would make the row invisible
    // to the `WHERE id = 'current'` read.
    id: rowId,
    last_processed_event_at: formatClickHouseDateTime(nextAt),
    processed_event_count: currentCount + progress.processedCount,
    last_event_id: nextEventId,
    updated_at: formatClickHouseDateTime(now),
  };
}

/** Append the next watermark row for one batch (read, merge, insert). */
export async function writeIngestState(
  executor: ClickHouseQueryExecutor,
  database: string,
  table: string,
  rowId: string,
  progress: IngestProgress,
): Promise<void> {
  const current = await readIngestState(executor, database, table, rowId);
  const next = advanceIngestState(current, progress, rowId);
  await executor.insert(
    `${assertDatabaseIdentifier(database)}.${table}`,
    [next as unknown as Record<string, unknown>],
  );
}
