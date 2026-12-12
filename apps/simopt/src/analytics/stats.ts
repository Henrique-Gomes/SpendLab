/**
 * Read-only analytics state for `GET /health` and `GET /api/data/summary`
 * (task 2.3; label coverage and the story sample from task 5.2a).
 *
 * Both endpoints answer the same questions about the pipeline, so both read them
 * here instead of through the write path. Since the ClickHouse swap there is no
 * `db-analytics` Postgres read left anywhere:
 *
 * - the **feature-row count** and the analytics transaction totals (count,
 *   amount, occurrence window, story count) are one aggregate over
 *   `policy_feature_rows FINAL`;
 * - the **dataset metadata** (`featureVersion`, fingerprint, row count,
 *   occurrence window) is derived from that same aggregate — see
 *   `src/analytics/dataset.ts`;
 * - the **ingest watermark** is the singleton `ingest_state` row, read with
 *   `FINAL`;
 * - the **label coverage** and the **story sample** the dashboard and the data
 *   screen render are `FINAL` reads filtered by the dataset's feature version.
 *
 * `FINAL` is mandatory: the consumer appends a feature version repeatedly (one
 * insert per batch, and a redelivery inserts again), so a read without it would
 * count duplicates until a background merge collapses them.
 *
 * The reader takes a `ClickHouseAnalyticsTarget` (executor + validated database)
 * so the service can share one client and the tests can hand it a scripted fake.
 * Nothing here imports a Prisma client.
 */

import { DEFAULT_LABEL_AS_OF, labelSummary, maturityCutoff } from "@spendlab/domain/labels";
import type { OutcomeSource, RiskOutcome } from "@spendlab/domain/labels";
import { createClickHouseConnection } from "../clickhouse/client.js";
import { qualifiedFeatureTable } from "../clickhouse/ddl.js";
import {
  createLazyClickHouseExecutor,
  type ClickHouseAnalyticsTarget,
  type ClickHouseQueryExecutor,
} from "../clickhouse/executor.js";
import { formatClickHouseDateTime, parseClickHouseDateTime } from "../clickhouse/mapper.js";
import { CLICKHOUSE_URL_VAR, type ClickHouseSettings } from "../clickhouse/settings.js";
import {
  datasetMetadataFrom,
  readDatasetAggregate,
  readIngestWatermark,
  type DatasetMetadata,
  type IngestWatermark,
} from "./dataset.js";
import { storedRowLabel } from "../sim/labels.js";

/** Health/summary key for the analytics store (now ClickHouse). */
export const ANALYTICS_STORE_NAME = "analytics";

export type { DatasetMetadata, IngestWatermark };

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

/** Everything health and the data summary report about the analytics store. */
export interface AnalyticsStats {
  /** Rows in `policy_feature_rows` after `FINAL`; equals `totals.count`. */
  featureRows: number;
  /** Dataset metadata; `null` until the first batch is applied. */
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
  /** `null` when nothing has been ingested (no feature rows). */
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
 * count disagrees with the aggregate can never report coverage above 100%.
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

/** A stored story row as the query returns it (timestamps as ClickHouse text). */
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

/**
 * Matured rows with a decided stored label, for one feature version.
 *
 * `$2` is the ISO 8601 maturity cutoff, converted back to the canonical
 * `DateTime64(3)` text the column stores, so the comparison never depends on a
 * session time zone (ClickHouse has none, but the parameter type does).
 */
export function selectLabeledRowsSql(database: string): string {
  return `
SELECT countIf(occurred_at <= {cutoff:DateTime64(3, 'UTC')}
           AND risk_outcome <> 'unknown') AS labeled_rows
  FROM ${qualifiedFeatureTable(database)} FINAL
 WHERE feature_version = {featureVersion:String}
`;
}

/** The dashboard's story sample: newest first, deterministic on a date tie. */
export function selectStoryRowsSql(database: string): string {
  return `
SELECT transaction_id,
       occurred_at,
       employee_name,
       merchant_name,
       merchant_category,
       amount_cents,
       risk_outcome,
       risk_type,
       outcome_source,
       label_matured_at,
       risk_score
  FROM ${qualifiedFeatureTable(database)} FINAL
 WHERE is_story
 ORDER BY occurred_at DESC, transaction_id ASC
 LIMIT {limit:UInt8}
`;
}

interface LabeledRow {
  labeled_rows: number | string;
}

interface StoryDbRow {
  transaction_id: string;
  occurred_at: string;
  employee_name: string;
  merchant_name: string;
  merchant_category: string;
  amount_cents: number;
  risk_outcome: string;
  risk_type: string;
  outcome_source: string;
  label_matured_at: string | null;
  risk_score: number | null;
}

export interface ClickHouseAnalyticsStatsStoreOptions {
  /** `CLICKHOUSE_URL`/database/user/password; `url: undefined` keeps it unconfigured. */
  settings: ClickHouseSettings;
  /** Test seam: a scripted executor; defaults to a live client on `settings`. */
  executor?: ClickHouseQueryExecutor;
}

/**
 * Create the read-only analytics stats reader.
 *
 * The client is created on first use, so a service with a missing or
 * unreachable analytics store still boots: health reports the store down from
 * its probe and never reaches this reader.
 */
export function createClickHouseAnalyticsStatsStore(
  options: ClickHouseAnalyticsStatsStoreOptions,
): AnalyticsStatsStore {
  const { settings } = options;
  const connection = options.executor === undefined
    ? createClickHouseConnection(settings, { application: "spendlab-simopt-stats" })
    : undefined;
  const target: ClickHouseAnalyticsTarget = {
    database: settings.database,
    executor:
      options.executor ?? createLazyClickHouseExecutor(() => connection!.get()),
  };

  async function read(): Promise<AnalyticsStats> {
    const [aggregate, ingest] = await Promise.all([
      readDatasetAggregate(target),
      readIngestWatermark(target),
    ]);

    return {
      featureRows: aggregate.rowCount,
      dataset: datasetMetadataFrom(aggregate),
      ingest,
      transactions: {
        count: aggregate.rowCount,
        amountCents: aggregate.totalAmountCents,
        firstAt: aggregate.firstAt,
        lastAt: aggregate.lastAt,
        stories: aggregate.stories,
      },
    };
  }

  async function readExtras(): Promise<DatasetExtras> {
    // The aggregate names the dataset; the story sample is independent. The
    // label count needs the label date, so it is the only second step.
    const [aggregate, stories] = await Promise.all([
      readDatasetAggregate(target),
      target.executor.query<StoryDbRow>(selectStoryRowsSql(target.database), {
        limit: STORY_ROW_LIMIT,
      }),
    ]);

    const window = labelCoverageWindow(DEFAULT_LABEL_AS_OF.toISOString());
    const projected = stories.map((story) =>
      storyRow(
        {
          transactionId: story.transaction_id,
          occurredAt: parseClickHouseDateTime(story.occurred_at).toISOString(),
          employeeName: story.employee_name,
          merchantName: story.merchant_name,
          merchantCategory: story.merchant_category,
          amountCents: story.amount_cents,
          riskOutcome: story.risk_outcome,
          riskType: story.risk_type,
          outcomeSource: story.outcome_source,
          labelMaturedAt:
            story.label_matured_at === null
              ? null
              : parseClickHouseDateTime(story.label_matured_at).toISOString(),
          riskScore: story.risk_score,
        },
        window.labelAsOf,
      ),
    );

    let labels: LabelCoverage | null = null;
    if (aggregate.featureVersion !== null && aggregate.rowCount > 0) {
      const [labeled] = await target.executor.query<LabeledRow>(
        selectLabeledRowsSql(target.database),
        {
          featureVersion: aggregate.featureVersion,
          cutoff: formatClickHouseDateTime(window.cutoff),
        },
      );
      labels = labelCoverage(
        window,
        aggregate.rowCount,
        Number(labeled?.labeled_rows ?? 0),
      );
    }

    return { labels, stories: projected };
  }

  async function close(): Promise<void> {
    await connection?.close();
  }

  return {
    configured:
      options.executor !== undefined ||
      (settings.url !== undefined && settings.url.length > 0),
    read,
    readExtras,
    close,
  };
}

/** The environment variable health/route errors name when the store is unset. */
export const ANALYTICS_STORE_ENV_VAR = CLICKHOUSE_URL_VAR;
