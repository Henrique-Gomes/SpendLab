/**
 * Read-only reads for `db-analytics` (task 4.5, extended in task 5.2a).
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
 * The web screens also need two things that are not pipeline state, so they are
 * read here too (`readExtras`, task 5.2a) and only the data summary reports them:
 *
 * - the **label coverage** the dashboard and the data screen render — matured
 *   rows at the dataset label date, the pre-split `loadDatasetMetadata` numbers;
 * - the **story sample**: the seven newest story transactions with their stored
 *   label view, which is the dashboard's "policy cases" table.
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
 * `to_char` makes the body stable. The one comparison against a timestamp column
 * (the label-coverage maturity cutoff) converts the parameter to UTC wall time
 * explicitly (`$2::timestamptz AT TIME ZONE 'UTC'`), so it does not depend on the
 * session time zone either.
 */

import { DEFAULT_LABEL_AS_OF, labelSummary, maturityCutoff } from "@spendlab/domain/labels";
import type { OutcomeSource, RiskOutcome } from "@spendlab/domain/labels";
import { storedRowLabel } from "../sim/labels.js";
import { createLazyPool, type LazyPool } from "../stores.js";

/** Health/summary key for `db-analytics`. */
export const ANALYTICS_STORE_NAME = "analytics";

/**
 * Clients for the read-only stats pool.
 *
 * `GET /api/data/summary` runs `read()` and `readExtras()` together: three
 * queries for the pipeline state, two for the dataset extras, then the label
 * count once the dataset label date is known — five concurrent reads at peak, so
 * the pool never queues them behind each other.
 */
const STATS_POOL_SIZE = 5;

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

/**
 * Label coverage at the dataset label date (task 5.2a).
 *
 * These are the numbers the pre-split `apps/web/src/lib/dataset.ts`
 * (`loadDatasetMetadata`) computed for the dashboard and the data screen: rows
 * that are matured by the 90-day rule at `labelAsOf` and carry a decided stored
 * label (`bad`/`clean`), out of the dataset's row count. Rows still inside their
 * maturity window are reported as unknown and are never counted as clean.
 */
export interface LabelCoverage {
  /** ISO 8601 label date the 90-day maturity gate used. */
  labelAsOf: string;
  /** Matured rows with a decided stored label. */
  labeledRows: number;
  /** Rows still inside the maturity window, plus matured rows with no label. */
  unknownRows: number;
  /** `labeledRows / rowCount`, 0–1; `0` for an empty dataset. */
  coverage: number;
}

/**
 * One dashboard "policy case": a story transaction with its stored label view.
 *
 * `riskOutcome`/`outcomeSource`/`labelMaturedAt` are the *gated* label
 * (`src/sim/labels.ts`): a row whose maturity is after the dataset label date is
 * `unknown`/`pending` with its maturity date, exactly what the pre-split
 * dashboard rendered through `deriveLabels`. `riskScore` is report-only and
 * reported as `0` when the payload carried none, like the simulation responses.
 */
export interface StoryRow {
  transactionId: string;
  /** ISO 8601 occurrence time. */
  occurredAt: string;
  employeeName: string;
  merchantName: string;
  merchantCategory: string;
  amountCents: number;
  riskOutcome: RiskOutcome;
  riskType: string;
  outcomeSource: OutcomeSource;
  /** ISO 8601 maturity of the label the row reports. */
  labelMaturedAt: string;
  riskScore: number;
}

/**
 * The dataset reads the dashboard/data screen need beyond the pipeline state
 * (task 5.2a). Only `GET /api/data/summary` reports them; health stays the
 * pipeline-state surface.
 */
export interface DatasetExtras {
  /** `null` when nothing has been ingested (no `FeatureMeta` row). */
  labels: LabelCoverage | null;
  /** Up to seven newest story rows, occurrence time descending. */
  stories: StoryRow[];
}

/** Story rows the dashboard shows; more than this are not requested. */
export const STORY_ROW_LIMIT = 7;

/** The label date and the maturity cutoff one dataset is measured at. */
export interface LabelCoverageWindow {
  /** Label date: the dataset's own, or the default `2026-02-28`. */
  labelAsOf: Date;
  /** Inclusive maturity cutoff: `labelAsOf − 90 days` (`maturityCutoff`). */
  cutoff: Date;
}

/**
 * The window label coverage is computed in.
 *
 * The 90-day maturity window is the domain rule (`maturityCutoff`), not a second
 * copy: a row counts as matured when `occurredAt <= cutoff`. `labelAsOf` falls
 * back to `DEFAULT_LABEL_AS_OF` when the dataset has none, like the pre-split
 * helper.
 */
export function labelCoverageWindow(labelAsOf: string | null): LabelCoverageWindow {
  const asOf = labelAsOf ? new Date(labelAsOf) : DEFAULT_LABEL_AS_OF;
  return { labelAsOf: asOf, cutoff: maturityCutoff(asOf) };
}

/**
 * Compose the coverage numbers from a matured-row count.
 *
 * `labelSummary` bounds the count to the dataset row count, so a store whose row
 * count disagrees with `FeatureMeta` can never report coverage above 100%.
 */
export function labelCoverage(
  window: LabelCoverageWindow,
  rowCount: number,
  labeledRows: number,
): LabelCoverage {
  const summary = labelSummary(rowCount, labeledRows);
  return {
    labelAsOf: window.labelAsOf.toISOString(),
    labeledRows: summary.labeled,
    unknownRows: summary.unknown,
    coverage: summary.coverage,
  };
}

/** A stored story row as the query returns it (timestamps as ISO text). */
export interface StoryRowSource {
  transactionId: string;
  occurredAt: string;
  employeeName: string;
  merchantName: string;
  merchantCategory: string;
  amountCents: number;
  riskOutcome: string;
  riskType: string;
  outcomeSource: string;
  labelMaturedAt: string | null;
  riskScore: number | null;
}

/** Project one stored story row into the response row, applying the label gate. */
export function storyRow(source: StoryRowSource, labelAsOf: Date): StoryRow {
  const occurredAt = new Date(source.occurredAt);
  const label = storedRowLabel(
    {
      transactionId: source.transactionId,
      occurredAt,
      labelMaturedAt: source.labelMaturedAt ? new Date(source.labelMaturedAt) : null,
      riskOutcome: source.riskOutcome,
      riskType: source.riskType,
      outcomeSource: source.outcomeSource,
    },
    labelAsOf,
  );

  return {
    transactionId: source.transactionId,
    occurredAt: occurredAt.toISOString(),
    employeeName: source.employeeName,
    merchantName: source.merchantName,
    merchantCategory: source.merchantCategory,
    amountCents: source.amountCents,
    riskOutcome: label.riskOutcome,
    riskType: label.riskType,
    outcomeSource: label.outcomeSource,
    labelMaturedAt: label.labelMaturedAt.toISOString(),
    riskScore: source.riskScore ?? 0,
  };
}

/** The read seam the routes depend on. */
export interface AnalyticsStatsStore {
  readonly configured: boolean;
  /** Read the totals, the dataset metadata, and the watermark. Never caches. */
  read(): Promise<AnalyticsStats>;
  /**
   * Read the label coverage and the story sample for the dashboard/data screens.
   * Never reads the pipeline state the caller already has.
   */
  readExtras(): Promise<DatasetExtras>;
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

/**
 * Matured rows with a decided stored label, for one feature version.
 *
 * `$2` is the ISO 8601 maturity cutoff; the explicit
 * `$2::timestamptz AT TIME ZONE 'UTC'` yields the same UTC wall clock the column
 * holds, so the comparison never depends on the session time zone. The decided
 * label condition is what makes this "stored analytics labels": a matured row
 * whose payload carried no outcome stays `unknown` and is not counted as labeled.
 */
const LABELED_ROWS_SQL = `
SELECT count(*) FILTER (
         WHERE "occurredAt" <= ($2::timestamptz AT TIME ZONE 'UTC')
           AND "riskOutcome" <> 'unknown'
       )::int AS "labeledRows"
  FROM "PolicyFeatureRow"
 WHERE "featureVersion" = $1
`;

/** The dashboard's story sample: newest first, deterministic on a date tie. */
const STORY_ROWS_SQL = `
SELECT "transactionId",
       to_char("occurredAt", ${ISO_UTC}) AS "occurredAt",
       "employeeName",
       "merchantName",
       "merchantCategory",
       "amountCents",
       "riskOutcome",
       "riskType",
       "outcomeSource",
       to_char("labelMaturedAt", ${ISO_UTC}) AS "labelMaturedAt",
       "riskScore"
  FROM "PolicyFeatureRow"
 WHERE "isStory"
 ORDER BY "occurredAt" DESC, "transactionId" ASC
 LIMIT $1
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

  async function readExtras(): Promise<DatasetExtras> {
    const client = pool.get();
    // The metadata and the story sample are independent; the label count needs
    // the label date, so it is the only second step.
    const [dataset, stories] = await Promise.all([
      client.query<DatasetMetadata>(DATASET_SQL),
      client.query<StoryRowSource>(STORY_ROWS_SQL, [STORY_ROW_LIMIT]),
    ]);

    const meta = dataset.rows[0] ?? null;
    const window = labelCoverageWindow(meta?.labelAsOf ?? null);

    let labels: LabelCoverage | null = null;
    if (meta !== null) {
      const labeled = await client.query<{ labeledRows: number }>(LABELED_ROWS_SQL, [
        meta.featureVersion,
        window.cutoff.toISOString(),
      ]);
      labels = labelCoverage(window, meta.rowCount, labeled.rows[0]?.labeledRows ?? 0);
    }

    return {
      labels,
      stories: stories.rows.map((story) => storyRow(story, window.labelAsOf)),
    };
  }

  return {
    configured:
      options.analyticsDatabaseUrl !== undefined && options.analyticsDatabaseUrl.length > 0,
    read,
    readExtras,
    close: () => pool.close(),
  };
}
