/**
 * Feature-row persistence seam for the ingestion consumer.
 *
 * The store is ClickHouse (`src/ingest/clickhouse-store.ts`) since task 2.1 of
 * `adopt-clickhouse-analytics`; this module keeps the contract the consumer and
 * the drain depend on, so the sink stays substitutable and the pure tests can
 * supply a recording double.
 *
 * One micro-batch is applied as one ordered call to {@link FeatureStore.applyBatch}:
 *
 * 1. **Payload columns.** Every row carries exactly what the `TransactionCreated`
 *    v1 event decides: identity, amount, time, employee/department and merchant
 *    attributes, the story flag, and the event-provided label and risk-engine
 *    fields. A duplicate delivery rewrites the same logical row instead of
 *    inserting a second one.
 * 2. **Feature pipeline.** The computed columns (spend aggregates, velocity and
 *    duplicate counts, z-score, new-merchant, country mismatch) are recomputed
 *    from the rows now persisted, in the reference order, with the shared
 *    algorithm. The ClickHouse writer appends the full recomputed set and relies
 *    on the table key plus `FINAL` to collapse redeliveries.
 * 3. **Watermark.** The ingest watermark and processed counter advance last.
 *
 * There is no retry, outbox, or dead-letter path; a failed batch leaves the
 * watermark behind (visible lag) and its jobs are terminal. That is the
 * ingestion contract.
 *
 * `processedEventCount` counts applied *events*, so a repeated delivery of one
 * transaction counts twice while leaving exactly one row — the distinct row
 * count is the feature-row count.
 */

/** A validated feature row, as the feature pipeline builds it. */
import type { FeatureRowInput } from "./feature-row.js";

/** How a batch advances the ingest watermark. */
export interface IngestProgress {
  /** Events applied by this batch; a repeat delivery counts again. */
  processedCount: number;
  /** Newest `publishedAt` among the applied events. */
  lastProcessedEventAt: Date;
  /** `eventId` of the event that carried `lastProcessedEventAt`. */
  lastEventId: string;
}

/** The persistence seam the consumer depends on. */
export interface FeatureStore {
  /** False when no ClickHouse URL is configured; the consumer stays off. */
  readonly configured: boolean;
  /** Environment variable that configures the store (`CLICKHOUSE_URL`). */
  readonly envVar: string;
  /**
   * Append one ordered micro-batch, recompute the feature columns, and advance
   * the watermark. Throwing leaves the watermark behind, so lag stays visible.
   */
  applyBatch(rows: readonly FeatureRowInput[], progress: IngestProgress): Promise<void>;
  close(): Promise<void>;
}

/** Minimal logger seam; `app.log` satisfies it. */
export interface FeatureStoreLogger {
  error(context: Record<string, unknown>, message: string): void;
  debug?(context: Record<string, unknown>, message: string): void;
}
