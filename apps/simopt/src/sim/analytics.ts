/**
 * `db-analytics` reads for simulation, evaluation, and optimization.
 *
 * The reader selects feature rows by the dataset's `featureVersion` and an
 * `occurredAt` window, exactly as the pre-split `lib/sim/simulate.ts` did:
 *
 * - `asOf` defaults to `FeatureMeta.lastTransactionAt` (then the wall clock for a
 *   metadata row with no rows, the pre-split fallback);
 * - `to` defaults to `asOf` and is capped at it, so a `to` after the dataset end
 *   cannot include rows `asOf` excluded;
 * - `from` is optional and inclusive;
 * - rows are ordered by occurrence time ascending.
 *
 * The client is generated into the gitignored `apps/simopt/generated/analytics`
 * and imported lazily through `#prisma/analytics`, exactly like the ingest write
 * path (`src/ingest/store.ts`). A service with a missing analytics URL still
 * boots, answers `/health`, and rejects the API with `503 STORE_UNAVAILABLE`
 * instead of failing to start; a checkout that has not run `npm run db:generate`
 * still runs the unit tests, because nothing here is imported until a route needs
 * a row.
 */

import type { PrismaClient } from "#prisma/analytics";
import type {
  AnalyticsReader,
  FeatureMetaRow,
  FeatureRow,
  FeatureRowQuery,
  FeatureRowsResult,
} from "./types.js";

/** Minimal logger seam; `app.log` satisfies it. */
export interface AnalyticsReaderLogger {
  error(context: Record<string, unknown>, message: string): void;
}

export interface PrismaAnalyticsReaderOptions {
  /** `ANALYTICS_DATABASE_URL`; `undefined` keeps the reader unconfigured. */
  analyticsDatabaseUrl: string | undefined;
  logger?: AnalyticsReaderLogger;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Create the Prisma-backed analytics reader.
 *
 * The client is created on first use (never at construction), so building the
 * service is side-effect free and a dead store is reported by the route that
 * needed it.
 */
export function createPrismaAnalyticsReader(
  options: PrismaAnalyticsReaderOptions,
): AnalyticsReader {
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
      // Do not cache a failed load: the next request retries the import instead
      // of failing forever with a stale rejection.
      loading.catch(() => {
        loading = undefined;
      });
    }
    return loading;
  }

  async function findFeatureMeta(): Promise<FeatureMetaRow | null> {
    const prisma = await load();
    const meta = await prisma.featureMeta.findUnique({ where: { id: "current" } });
    if (!meta) {
      return null;
    }
    return {
      featureVersion: meta.featureVersion,
      fingerprint: meta.fingerprint,
      rowCount: meta.rowCount,
      lastTransactionAt: meta.lastTransactionAt,
      labelAsOf: meta.labelAsOf,
    };
  }

  async function getFeatureMeta(): Promise<FeatureMetaRow> {
    const meta = await findFeatureMeta();
    if (meta === null) {
      throw new Error("DATASET_NOT_SEEDED");
    }
    return meta;
  }

  async function loadFeatureRows(options: FeatureRowQuery = {}): Promise<FeatureRowsResult> {
    const meta = await getFeatureMeta();
    const prisma = await load();

    const asOf = options.asOf ?? meta.lastTransactionAt ?? new Date();
    const to = options.to ?? asOf;
    // The pre-split simulator capped `to` at `asOf`; preserve that so an
    // out-of-range `to` cannot widen the read past the requested cutoff.
    const upper = to.getTime() < asOf.getTime() ? to : asOf;
    const from = options.from;

    const rows = await prisma.policyFeatureRow.findMany({
      where: {
        featureVersion: meta.featureVersion,
        occurredAt: {
          ...(from === undefined ? {} : { gte: from }),
          lte: upper,
        },
      },
      orderBy: { occurredAt: "asc" },
    });

    return { meta, rows: rows as FeatureRow[] };
  }

  async function findFeatureRow(transactionId: string): Promise<FeatureRow | null> {
    const prisma = await load();
    const row = await prisma.policyFeatureRow.findUnique({ where: { transactionId } });
    return row === null ? null : (row as FeatureRow);
  }

  async function close(): Promise<void> {
    const active = client;
    client = undefined;
    loading = undefined;
    if (active === undefined) {
      return;
    }
    await active.$disconnect().catch((error: unknown) => {
      logger?.error({ err: describeError(error) }, "analytics read client could not be disconnected");
    });
  }

  return {
    configured: analyticsDatabaseUrl !== undefined && analyticsDatabaseUrl.length > 0,
    getFeatureMeta,
    findFeatureMeta,
    loadFeatureRows,
    findFeatureRow,
    close,
  };
}
