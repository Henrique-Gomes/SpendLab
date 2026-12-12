/**
 * Feature-row persistence for the ingestion consumer.
 *
 * One micro-batch is applied as one Postgres transaction: every row is upserted
 * by `transactionId` and the `IngestState` watermark advances in the same
 * transaction. That gives the consumer two properties the ingestion spec asks
 * for:
 *
 * - **Idempotent duplicates.** `PolicyFeatureRow.transactionId` is the primary
 *   key, so a duplicate delivery updates the existing row instead of inserting a
 *   second one.
 * - **A watermark that never runs backwards.** `IngestState` keeps the newest
 *   publication time it has processed (`GREATEST`) while the processed counter
 *   only ever increments, so a batch that arrives late cannot rewind lag.
 *
 * `processedEventCount` counts applied *events*, so a repeated delivery of one
 * transaction counts twice while leaving exactly one row — the row count is a
 * separate, distinct number (and `FeatureMeta.rowCount` owns it in task 4.4).
 *
 * The analytics Prisma client is loaded lazily and imported dynamically: it is
 * generated into the gitignored `apps/simopt/generated/analytics`, and the
 * service must boot, answer `/health`, and run unit tests without it. The store
 * reports `configured: false` when `ANALYTICS_DATABASE_URL` is unset, which is
 * how the consumer knows not to start.
 */

import type { Prisma, PrismaClient } from "#prisma/analytics";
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
  /** False when no analytics database URL is configured; the consumer stays off. */
  readonly configured: boolean;
  /**
   * Upsert every row of one ordered micro-batch and advance the watermark, in
   * one transaction. Throwing rolls the whole batch back.
   */
  applyBatch(rows: readonly FeatureRowInput[], progress: IngestProgress): Promise<void>;
  close(): Promise<void>;
}

/** Minimal logger seam; `app.log` satisfies it. */
export interface FeatureStoreLogger {
  error(context: Record<string, unknown>, message: string): void;
}

export interface PrismaFeatureStoreOptions {
  /** `ANALYTICS_DATABASE_URL`; `undefined` means the analytics store is unconfigured. */
  analyticsDatabaseUrl: string | undefined;
  logger?: FeatureStoreLogger;
}

/**
 * Monotonic `IngestState` upsert.
 *
 * `GREATEST` ignores NULLs in Postgres, so the first batch (no row yet) and a
 * late batch both behave: the watermark keeps the newest publication time, the
 * counter always adds, and `lastEventId` only moves forward together with the
 * watermark. Both statements of a batch run in one transaction, so the row and
 * the watermark cannot disagree.
 */
const INGEST_STATE_UPSERT_SQL = `
INSERT INTO "IngestState" ("id", "lastProcessedEventAt", "processedEventCount", "lastEventId", "updatedAt")
VALUES ('current', $1::timestamptz, $2::int, $3::text, now())
ON CONFLICT ("id") DO UPDATE SET
  "lastProcessedEventAt" = GREATEST("IngestState"."lastProcessedEventAt", EXCLUDED."lastProcessedEventAt"),
  "processedEventCount" = "IngestState"."processedEventCount" + EXCLUDED."processedEventCount",
  "lastEventId" = CASE
    WHEN "IngestState"."lastProcessedEventAt" IS NULL
      OR EXCLUDED."lastProcessedEventAt" >= "IngestState"."lastProcessedEventAt"
    THEN EXCLUDED."lastEventId"
    ELSE "IngestState"."lastEventId"
  END,
  "updatedAt" = now()
`;

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Create the Postgres-backed feature store for `db-analytics`.
 *
 * The client is created on first use (not at construction), so a service with a
 * missing or unreachable analytics store still boots and reports it down through
 * `/health` instead of failing to start.
 */
export function createPrismaFeatureStore(options: PrismaFeatureStoreOptions): FeatureStore {
  const { analyticsDatabaseUrl, logger } = options;

  let client: PrismaClient | undefined;
  let loading: Promise<PrismaClient> | undefined;

  async function load(): Promise<PrismaClient> {
    if (client !== undefined) {
      return client;
    }
    if (analyticsDatabaseUrl === undefined || analyticsDatabaseUrl.length === 0) {
      throw new Error("ANALYTICS_DATABASE_URL is not set");
    }
    if (loading === undefined) {
      loading = (async () => {
        const { PrismaClient: AnalyticsClient } = await import("#prisma/analytics");
        const created = new AnalyticsClient({ datasourceUrl: analyticsDatabaseUrl });
        client = created;
        return created;
      })();
      // Do not cache a failed load: the next batch retries the import instead of
      // failing forever with a stale rejection.
      loading.catch(() => {
        loading = undefined;
      });
    }
    return loading;
  }

  async function applyBatch(rows: readonly FeatureRowInput[], progress: IngestProgress): Promise<void> {
    if (rows.length === 0) {
      return;
    }
    const prisma = await load();

    const statements: Prisma.PrismaPromise<unknown>[] = rows.map((row) => {
      const { transactionId, ...rest } = row;
      return prisma.policyFeatureRow.upsert({
        where: { transactionId },
        create: { ...row } satisfies Prisma.PolicyFeatureRowUncheckedCreateInput,
        update: { ...rest } satisfies Omit<Prisma.PolicyFeatureRowUncheckedCreateInput, "transactionId">,
      });
    });
    statements.push(
      prisma.$executeRawUnsafe(
        INGEST_STATE_UPSERT_SQL,
        progress.lastProcessedEventAt,
        progress.processedCount,
        progress.lastEventId,
      ),
    );

    await prisma.$transaction(statements);
  }

  async function close(): Promise<void> {
    const active = client;
    client = undefined;
    loading = undefined;
    if (active === undefined) {
      return;
    }
    await active.$disconnect().catch((error: unknown) => {
      logger?.error({ err: describeError(error) }, "analytics client could not be disconnected");
    });
  }

  return {
    configured: analyticsDatabaseUrl !== undefined && analyticsDatabaseUrl.length > 0,
    applyBatch,
    close,
  };
}
