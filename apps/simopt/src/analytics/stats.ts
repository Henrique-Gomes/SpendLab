/**
 * Read-only statistics for `db-analytics` (task 4.5).
 *
 * Health and the data summary answer the same questions about the pipeline, so
 * both read them here instead of through the write path:
 *
 * - the **feature-row count** and the analytics transaction totals (count,
 *   amount, occurrence window, story count);
 * - the **dataset metadata** (`FeatureMeta`, id `current`) the feature pipeline
 *   maintains;
 * - the **ingest watermark** (`IngestState`, id `current`): last processed
 *   event time, processed event count, and the last event id.
 *
 * The reader talks to `db-analytics` with `pg`, not through the generated
 * Prisma client. `/health` is the liveness surface of the service, so it must
 * not depend on a client that is generated into a gitignored directory: a fresh
 * checkout can answer health (and report the store down or the tables empty)
 * before `npm run db:generate`. The write path keeps using Prisma
 * (`src/ingest/store.ts`); this module only ever reads.
 *
 * Timestamps are projected to ISO 8601 UTC text in SQL. Prisma stores
 * `DateTime` as `TIMESTAMP(3)` **without** a time zone holding UTC wall time, so
 * a client that parsed them in the host's zone would report different instants
 * than the consumer wrote, and the JSON body would depend on the machine.
 * `to_char` makes the body stable.
 */

import { createLazyPool, type LazyPool } from "../stores.js";

/** Health/summary key for `db-analytics`. */
export const ANALYTICS_STORE_NAME = "analytics";

/** Clients for the read-only stats pool: three parallel reads at most. */
const STATS_POOL_SIZE = 3;

/** The aggregate over 30k rows is milliseconds; this only bounds a hung store. */
const STATS_QUERY_TIMEOUT_MS = 5_000;

/** `to_char` pattern that renders a timestamp column as ISO 8601 UTC. */
const ISO_UTC = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;

/**
 * `FeatureMeta` as reported by health and the summary.
 *
 * It is the analytics-side dataset identity: one row, id `current`, refreshed by
 * the feature pipeline from the persisted rows. `null` until the first batch
 * lands, which is how an empty analytics store is represented.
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
  /** ISO 8601 label as-of date the pipeline stamped; `null` when unset. */
  labelAsOf: string | null;
  riskEngineVersion: string | null;
  /** Risk-score calibration payload; `null` — it is a control-plane diagnostic. */
  calibration: unknown;
  /** ISO 8601 time of the last metadata refresh. */
  updatedAt: string;
}

/**
 * `IngestState` as reported by health and the summary: the pipeline watermark.
 *
 * `lastProcessedEventAt` is the newest event publication time the consumer has
 * fully processed, `processedEventCount` counts applied events (a duplicate
 * delivery counts again while leaving one row), and `lastEventId` names the
 * event carrying the watermark. An empty store reports the zero state instead
 * of `null`, so consumers never have to special-case a missing row.
 */
export interface IngestWatermark {
  /** ISO 8601 publication time of the newest processed event. */
  lastProcessedEventAt: string | null;
  processedEventCount: number;
  lastEventId: string | null;
  /** ISO 8601 time of the last watermark write; `null` before the first batch. */
  updatedAt: string | null;
}

/** Analytics transaction totals derived from the live feature rows. */
export interface AnalyticsTotals {
  /** Feature rows in the store: one live row per delivered transaction. */
  count: number;
  amountCents: number;
  /** ISO 8601 earliest occurrence time; `null` when the store is empty. */
  firstAt: string | null;
  /** ISO 8601 latest occurrence time; `null` when the store is empty. */
  lastAt: string | null;
  stories: number;
}

/** Everything health and the data summary report about `db-analytics`. */
export interface AnalyticsStats {
  /** Rows in `PolicyFeatureRow`; equals `totals.count` (one row per transaction). */
  featureRows: number;
  /** `FeatureMeta`; `null` until the first batch is applied. */
  dataset: DatasetMetadata | null;
  ingest: IngestWatermark;
  transactions: AnalyticsTotals;
}

/** The read seam the routes depend on. */
export interface AnalyticsStatsStore {
  readonly configured: boolean;
  /** Read the totals, the dataset metadata, and the watermark. Never caches. */
  read(): Promise<AnalyticsStats>;
  close(): Promise<void>;
}

export interface AnalyticsStatsStoreOptions {
  /** `ANALYTICS_DATABASE_URL`; `undefined` keeps the reader unconfigured. */
  analyticsDatabaseUrl: string | undefined;
}

const EMPTY_WATERMARK: IngestWatermark = {
  lastProcessedEventAt: null,
  processedEventCount: 0,
  lastEventId: null,
  updatedAt: null,
};

const TOTALS_SQL = `
SELECT count(*)::int AS "count",
       COALESCE(sum("amountCents"), 0)::bigint AS "amountCents",
       to_char(min("occurredAt"), ${ISO_UTC}) AS "firstAt",
       to_char(max("occurredAt"), ${ISO_UTC}) AS "lastAt",
       count(*) FILTER (WHERE "isStory")::int AS "stories"
  FROM "PolicyFeatureRow"
`;

const DATASET_SQL = `
SELECT "featureVersion",
       "fingerprint",
       "seed",
       "rowCount",
       to_char("lastTransactionAt", ${ISO_UTC}) AS "lastTransactionAt",
       to_char("labelAsOf", ${ISO_UTC}) AS "labelAsOf",
       "riskEngineVersion",
       "calibration",
       to_char("updatedAt", ${ISO_UTC}) AS "updatedAt"
  FROM "FeatureMeta"
 WHERE "id" = 'current'
`;

const INGEST_STATE_SQL = `
SELECT to_char("lastProcessedEventAt", ${ISO_UTC}) AS "lastProcessedEventAt",
       "processedEventCount",
       "lastEventId",
       to_char("updatedAt", ${ISO_UTC}) AS "updatedAt"
  FROM "IngestState"
 WHERE "id" = 'current'
`;

/** Raw row shape of the totals statement; `pg` returns `bigint` as a string. */
interface TotalsRow {
  count: number;
  amountCents: string;
  firstAt: string | null;
  lastAt: string | null;
  stories: number;
}

/**
 * Create the read-only analytics stats reader.
 *
 * The pool is created on first read, so a service with a missing or unreachable
 * analytics store still boots: health reports the store down from its probe and
 * never reaches this reader.
 */
export function createAnalyticsStatsStore(
  options: AnalyticsStatsStoreOptions,
): AnalyticsStatsStore {
  const pool: LazyPool = createLazyPool(
    ANALYTICS_STORE_NAME,
    "ANALYTICS_DATABASE_URL",
    options.analyticsDatabaseUrl,
    { max: STATS_POOL_SIZE, queryTimeoutMs: STATS_QUERY_TIMEOUT_MS },
  );

  async function read(): Promise<AnalyticsStats> {
    const client = pool.get();
    const [totals, dataset, ingest] = await Promise.all([
      client.query<TotalsRow>(TOTALS_SQL),
      client.query<DatasetMetadata>(DATASET_SQL),
      client.query<IngestWatermark>(INGEST_STATE_SQL),
    ]);

    const row = totals.rows[0];
    const count = row?.count ?? 0;

    return {
      featureRows: count,
      dataset: dataset.rows[0] ?? null,
      ingest: ingest.rows[0] ?? EMPTY_WATERMARK,
      transactions: {
        count,
        amountCents: Number(row?.amountCents ?? 0),
        firstAt: row?.firstAt ?? null,
        lastAt: row?.lastAt ?? null,
        stories: row?.stories ?? 0,
      },
    };
  }

  return {
    configured:
      options.analyticsDatabaseUrl !== undefined && options.analyticsDatabaseUrl.length > 0,
    read,
    close: () => pool.close(),
  };
}
