/**
 * Feature-row persistence for the ingestion consumer.
 *
 * One micro-batch is applied as one Postgres transaction, in this order:
 *
 * 1. **Payload upsert.** Every row is upserted by `transactionId` with the
 *    columns the `TransactionCreated` v1 event decides: identity, amount, time,
 *    employee/department and merchant attributes, the story flag, and the
 *    event-provided label and risk-engine fields. Duplicate deliveries update
 *    the existing row instead of inserting a second one.
 * 2. **Feature pipeline.** The computed columns (spend aggregates, velocity and
 *    duplicate counts, z-score, new-merchant, country mismatch) are recomputed
 *    from the rows now persisted, in the reference order, and only the rows that
 *    changed are updated (see `feature-pipeline.ts`). The dataset metadata row
 *    (`FeatureMeta`) is refreshed from the same pass.
 * 3. **Watermark.** `IngestState` advances its watermark and processed counter.
 *
 * All three steps share one transaction, which is what gives the pipeline its
 * failure behavior: a failed recompute rolls the payload upserts back too, so
 * the batch stays recoverable (its jobs are failed, `retryLimit` is 0) and the
 * watermark does not move — the lag stays visible. There is no retry, outbox, or
 * dead-letter path; that is the ingestion contract.
 *
 * The watermark never runs backwards: `IngestState` keeps the newest publication
 * time it has processed (`GREATEST`) while the processed counter only ever
 * increments, so a batch that arrives late cannot rewind lag.
 *
 * `processedEventCount` counts applied *events*, so a repeated delivery of one
 * transaction counts twice while leaving exactly one row — the distinct row
 * count is `FeatureMeta.rowCount`, maintained by the pipeline.
 *
 * The analytics Prisma client is loaded lazily and imported dynamically: it is
 * generated into the gitignored `apps/simopt/generated/analytics`, and the
 * service must boot, answer `/health`, and run unit tests without it. The store
 * reports `configured: false` when `ANALYTICS_DATABASE_URL` is unset, which is
 * how the consumer knows not to start.
 */

import type { Prisma, PrismaClient } from "#prisma/analytics";
import {
  FEATURE_META_ID,
  planFeatureRecompute,
  type StoredFeatureRow,
} from "./feature-pipeline.js";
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
   * Upsert one ordered micro-batch, recompute the feature columns, and advance
   * the watermark, in one transaction. Throwing rolls the whole batch back.
   */
  applyBatch(rows: readonly FeatureRowInput[], progress: IngestProgress): Promise<void>;
  close(): Promise<void>;
}

/** Minimal logger seam; `app.log` satisfies it. */
export interface FeatureStoreLogger {
  error(context: Record<string, unknown>, message: string): void;
  debug?(context: Record<string, unknown>, message: string): void;
}

export interface PrismaFeatureStoreOptions {
  /** `ANALYTICS_DATABASE_URL`; `undefined` means the analytics store is unconfigured. */
  analyticsDatabaseUrl: string | undefined;
  logger?: FeatureStoreLogger;
}

/**
 * Upper bound for one batch transaction: payload upserts, the full feature
 * recompute, and the watermark. The recompute reads the whole feature version,
 * so a large batch legitimately takes longer than Prisma's 5s default.
 */
export const BATCH_TRANSACTION_TIMEOUT_MS = 120_000;

/** How long a batch may wait for a free connection before failing. */
export const BATCH_TRANSACTION_MAX_WAIT_MS = 30_000;

/** Rows per bulk `UPDATE … FROM jsonb_to_recordset(…)` statement. */
export const FEATURE_UPDATE_CHUNK_SIZE = 500;

/**
 * Columns the recompute reads back: the inputs of the feature computation plus
 * the computed values currently stored, so unchanged rows are skipped.
 */
const RECOMPUTE_SELECT = {
  transactionId: true,
  occurredAt: true,
  amountCents: true,
  employeeId: true,
  departmentId: true,
  employeeCountry: true,
  merchantId: true,
  merchantCategory: true,
  merchantCountry: true,
  hourOfDay: true,
  dayOfWeek: true,
  isWeekend: true,
  employeeDailySpendCents: true,
  employeeMonthlySpendCents: true,
  departmentMonthlySpendCents: true,
  employeeCategoryMonthlySpendCents: true,
  employeeTxnCount24h: true,
  employeeTxnCount7d: true,
  employeeMerchantTxnCount30d: true,
  duplicateCount48h: true,
  amountZscore: true,
  isNewMerchant: true,
  countryMismatch: true,
} as const;

/** The exact row shape {@link RECOMPUTE_SELECT} reads back. */
type RecomputeRow = Prisma.PolicyFeatureRowGetPayload<{ select: typeof RECOMPUTE_SELECT }>;

/**
 * Bulk update of the computed columns.
 *
 * One statement per chunk, one `jsonb` parameter: no per-row round trip and no
 * parameter-count ceiling. `jsonb_to_recordset` keeps the payload types explicit
 * (`integer`, `boolean`, `double precision`); none of the columns in this
 * statement are timestamps, so no session time zone can influence the write.
 */
const FEATURE_UPDATE_SQL = `
UPDATE "PolicyFeatureRow" AS target
SET "hourOfDay" = value."hourOfDay",
    "dayOfWeek" = value."dayOfWeek",
    "isWeekend" = value."isWeekend",
    "employeeDailySpendCents" = value."employeeDailySpendCents",
    "employeeMonthlySpendCents" = value."employeeMonthlySpendCents",
    "departmentMonthlySpendCents" = value."departmentMonthlySpendCents",
    "employeeCategoryMonthlySpendCents" = value."employeeCategoryMonthlySpendCents",
    "employeeTxnCount24h" = value."employeeTxnCount24h",
    "employeeTxnCount7d" = value."employeeTxnCount7d",
    "employeeMerchantTxnCount30d" = value."employeeMerchantTxnCount30d",
    "duplicateCount48h" = value."duplicateCount48h",
    "amountZscore" = value."amountZscore",
    "isNewMerchant" = value."isNewMerchant",
    "countryMismatch" = value."countryMismatch"
FROM jsonb_to_recordset($1::jsonb) AS value(
  "transactionId" text,
  "hourOfDay" integer,
  "dayOfWeek" integer,
  "isWeekend" boolean,
  "employeeDailySpendCents" integer,
  "employeeMonthlySpendCents" integer,
  "departmentMonthlySpendCents" integer,
  "employeeCategoryMonthlySpendCents" integer,
  "employeeTxnCount24h" integer,
  "employeeTxnCount7d" integer,
  "employeeMerchantTxnCount30d" integer,
  "duplicateCount48h" integer,
  "amountZscore" double precision,
  "isNewMerchant" boolean,
  "countryMismatch" boolean
)
WHERE target."transactionId" = value."transactionId"
`;

/**
 * Monotonic `IngestState` upsert.
 *
 * `GREATEST` ignores NULLs in Postgres, so the first batch (no row yet) and a
 * late batch both behave: the watermark keeps the newest publication time, the
 * counter always adds, and `lastEventId` only moves forward together with the
 * watermark.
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

function chunks<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

/** Regroup a Prisma row into the shape the pure planner expects. */
function toStoredRow(row: RecomputeRow): StoredFeatureRow {
  return {
    transactionId: row.transactionId,
    occurredAt: row.occurredAt,
    amountCents: row.amountCents,
    employeeId: row.employeeId,
    departmentId: row.departmentId,
    employeeCountry: row.employeeCountry,
    merchantId: row.merchantId,
    merchantCategory: row.merchantCategory,
    merchantCountry: row.merchantCountry,
    stored: {
      hourOfDay: row.hourOfDay,
      dayOfWeek: row.dayOfWeek,
      isWeekend: row.isWeekend,
      employeeDailySpendCents: row.employeeDailySpendCents,
      employeeMonthlySpendCents: row.employeeMonthlySpendCents,
      departmentMonthlySpendCents: row.departmentMonthlySpendCents,
      employeeCategoryMonthlySpendCents: row.employeeCategoryMonthlySpendCents,
      employeeTxnCount24h: row.employeeTxnCount24h,
      employeeTxnCount7d: row.employeeTxnCount7d,
      employeeMerchantTxnCount30d: row.employeeMerchantTxnCount30d,
      duplicateCount48h: row.duplicateCount48h,
      amountZscore: row.amountZscore,
      isNewMerchant: row.isNewMerchant,
      countryMismatch: row.countryMismatch,
    },
  };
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

  /**
   * Recompute every computed column of one feature version from the rows that
   * are persisted inside `transaction`, and refresh the dataset metadata.
   *
   * Runs inside the batch transaction: whatever fails here — the read, the
   * computation, the bulk update, the metadata write — throws and takes the
   * whole batch with it.
   */
  async function recomputeFeatureVersion(
    transaction: Prisma.TransactionClient,
    featureVersion: string,
  ): Promise<void> {
    const rows = await transaction.policyFeatureRow.findMany({
      where: { featureVersion },
      select: RECOMPUTE_SELECT,
    });

    const plan = planFeatureRecompute(featureVersion, rows.map(toStoredRow));

    for (const chunk of chunks(plan.updates, FEATURE_UPDATE_CHUNK_SIZE)) {
      await transaction.$executeRawUnsafe(
        FEATURE_UPDATE_SQL,
        JSON.stringify(
          chunk.map((update) => ({
            transactionId: update.transactionId,
            hourOfDay: update.features.hourOfDay,
            dayOfWeek: update.features.dayOfWeek,
            isWeekend: update.features.isWeekend,
            employeeDailySpendCents: update.features.employeeDailySpendCents,
            employeeMonthlySpendCents: update.features.employeeMonthlySpendCents,
            departmentMonthlySpendCents: update.features.departmentMonthlySpendCents,
            employeeCategoryMonthlySpendCents: update.features.employeeCategoryMonthlySpendCents,
            employeeTxnCount24h: update.features.employeeTxnCount24h,
            employeeTxnCount7d: update.features.employeeTxnCount7d,
            employeeMerchantTxnCount30d: update.features.employeeMerchantTxnCount30d,
            duplicateCount48h: update.features.duplicateCount48h,
            amountZscore: update.features.amountZscore,
            isNewMerchant: update.features.isNewMerchant,
            countryMismatch: update.features.countryMismatch,
          })),
        ),
      );
    }

    await transaction.featureMeta.upsert({
      where: { id: FEATURE_META_ID },
      create: { id: FEATURE_META_ID, ...plan.meta },
      update: { ...plan.meta },
    });

    logger?.debug?.(
      {
        featureVersion,
        rows: plan.rowCount,
        updated: plan.updates.length,
        fingerprint: plan.meta.fingerprint,
      },
      "feature pipeline recomputed the analytics rows",
    );
  }

  async function applyBatch(rows: readonly FeatureRowInput[], progress: IngestProgress): Promise<void> {
    if (rows.length === 0) {
      return;
    }
    const prisma = await load();
    const featureVersions = [...new Set(rows.map((row) => row.featureVersion))];

    await prisma.$transaction(
      async (transaction) => {
        // 1. Payload columns: exactly what the event decides, upserted by id.
        for (const row of rows) {
          const { transactionId, ...rest } = row;
          await transaction.policyFeatureRow.upsert({
            where: { transactionId },
            create: { ...row } satisfies Prisma.PolicyFeatureRowUncheckedCreateInput,
            update: { ...rest } satisfies Omit<
              Prisma.PolicyFeatureRowUncheckedCreateInput,
              "transactionId"
            >,
          });
        }

        // 2. Computed columns and dataset metadata, before the watermark moves.
        for (const featureVersion of featureVersions) {
          await recomputeFeatureVersion(transaction, featureVersion);
        }

        // 3. Watermark.
        await transaction.$executeRawUnsafe(
          INGEST_STATE_UPSERT_SQL,
          progress.lastProcessedEventAt,
          progress.processedCount,
          progress.lastEventId,
        );
      },
      { timeout: BATCH_TRANSACTION_TIMEOUT_MS, maxWait: BATCH_TRANSACTION_MAX_WAIT_MS },
    );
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
