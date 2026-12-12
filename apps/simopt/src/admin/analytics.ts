/**
 * Analytics truncate for `db-analytics` (task 4.6).
 *
 * Reset must leave the analytics store as if the pipeline had never run, so the
 * ledger's republished event stream is the only thing that rebuilds it:
 *
 * - `PolicyFeatureRow` — every feature row, so the stream cannot mix with rows
 *   from the previous seed (or with a transaction the truncated ledger no longer
 *   has);
 * - `FeatureMeta` — the dataset metadata (fingerprint, row count, seed identity),
 *   which the feature pipeline writes again from the first batch;
 * - `IngestState` — the watermark and the processed-event counter, so a truncate
 *   is not reported as a caught-up pipeline with zero events applied.
 *
 * One statement, three tables, no `CASCADE`: `db-analytics` holds exactly these
 * three tables, so a truncate that named anything else would mean the store
 * drifted from `prisma/analytics/schema.prisma`. The two reads that report what
 * was cleared run first, because `TRUNCATE` reports nothing useful back.
 *
 * The reader uses `pg`, not the generated Prisma client, for the same reason
 * `src/analytics/stats.ts` does: admin maintenance must work on a checkout that
 * has not run `npm run db:generate`, and it must not depend on the write path's
 * client lifecycle. The pool's statement timeout is generous — `TRUNCATE` needs
 * an `ACCESS EXCLUSIVE` lock, and it waits for an in-flight ingest batch to end
 * (the reset pauses the consumer first, so in practice there is none).
 */

import { createLazyPool, type LazyPool } from "../stores.js";

/** Clients for the reset pool: the two reads run in parallel, then the truncate. */
const RESET_POOL_SIZE = 2;

/** `TRUNCATE` waits for an in-flight batch; the consumer is paused before this. */
const RESET_QUERY_TIMEOUT_MS = 60_000;

/** What the truncate removed, read before the tables were emptied. */
export interface AnalyticsCleared {
  /** `PolicyFeatureRow` rows removed. */
  featureRows: number;
  /** `processedEventCount` the truncated watermark had counted. */
  processedEvents: number;
}

/** The truncate seam the reset depends on. */
export interface AnalyticsResetter {
  truncate(): Promise<AnalyticsCleared>;
  close(): Promise<void>;
}

export interface AnalyticsResetterOptions {
  /** `ANALYTICS_DATABASE_URL`; `undefined` fails the truncate when it runs. */
  analyticsDatabaseUrl: string | undefined;
}

const FEATURE_ROWS_SQL = `SELECT count(*)::int AS "featureRows" FROM "PolicyFeatureRow"`;

const INGEST_STATE_SQL = `
  SELECT COALESCE("processedEventCount", 0)::int AS "processedEvents"
    FROM "IngestState"
   WHERE "id" = 'current'
`;

/** Every analytics table, in one statement: no `CASCADE`, no other store. */
export const ANALYTICS_TRUNCATE_SQL = 'TRUNCATE TABLE "PolicyFeatureRow", "IngestState", "FeatureMeta"';

/**
 * Create the analytics resetter.
 *
 * The pool is created on first use, so a service with a missing analytics URL
 * still boots; the truncate fails when it runs, and the reset reports a 500
 * instead of claiming a clean store.
 */
export function createAnalyticsResetter(options: AnalyticsResetterOptions): AnalyticsResetter {
  const pool: LazyPool = createLazyPool(
    "analytics",
    "ANALYTICS_DATABASE_URL",
    options.analyticsDatabaseUrl,
    { max: RESET_POOL_SIZE, queryTimeoutMs: RESET_QUERY_TIMEOUT_MS },
  );

  async function truncate(): Promise<AnalyticsCleared> {
    const client = pool.get();
    const [rows, ingest] = await Promise.all([
      client.query<{ featureRows: number }>(FEATURE_ROWS_SQL),
      client.query<{ processedEvents: number }>(INGEST_STATE_SQL),
    ]);

    const cleared: AnalyticsCleared = {
      featureRows: rows.rows[0]?.featureRows ?? 0,
      processedEvents: ingest.rows[0]?.processedEvents ?? 0,
    };

    await client.query(ANALYTICS_TRUNCATE_SQL);
    return cleared;
  }

  return {
    truncate,
    close: () => pool.close(),
  };
}
