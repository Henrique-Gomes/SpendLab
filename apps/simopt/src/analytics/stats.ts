/**
 * Read-only analytics state for `GET /health` and `GET /api/data/summary`
 * (task 2.3; derived label coverage and the story sample from
 * `transaction-outcomes` phase 3).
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
 * - the **transaction ingest watermark** is the singleton `ingest_state` row and
 *   the **outcome ingest watermark** the singleton `outcome_ingest_state` row,
 *   both read with `FINAL` and both independent;
 * - the **outcome replica row count** is `transaction_outcomes FINAL`;
 * - the **label coverage** and the **story sample** are derived at read time from
 *   the replica: the coverage is the label view of every dataset row at the
 *   dataset label date (`deriveLabels`, so row maturity decides it), and each
 *   story row reports the label of its own observations (see
 *   `src/sim/labels.ts`).
 *
 * `FINAL` is mandatory: the consumer appends a feature version repeatedly (one
 * insert per batch, and a redelivery inserts again), so a read without it would
 * count duplicates until a background merge collapses them. The same holds for
 * the outcome replica.
 *
 * The coverage read pulls the dataset's `(transactionId, occurredAt)` pairs only —
 * 30,010 rows of two small columns — because the derivation needs nothing else
 * from a feature row; the full rows are read by simulation and optimization.
 *
 * The reader takes a `ClickHouseAnalyticsTarget` (executor + validated database)
 * so the service can share one client and the tests can hand it a scripted fake.
 * Nothing here imports a Prisma client.
 */

import {
  DEFAULT_LABEL_AS_OF,
  deriveLabels,
  labelSummary,
  maturityCutoff,
  summarizeLabels,
} from "@spendlab/domain/labels";
import type { LabelRowInput, OutcomeSource, RiskOutcome, RowLabel } from "@spendlab/domain/labels";
import { createClickHouseConnection } from "../clickhouse/client.js";
import { qualifiedFeatureTable } from "../clickhouse/ddl.js";
import {
  createLazyClickHouseExecutor,
  type ClickHouseAnalyticsTarget,
  type ClickHouseQueryExecutor,
} from "../clickhouse/executor.js";
import { parseClickHouseDateTime } from "../clickhouse/mapper.js";
import { CLICKHOUSE_URL_VAR, type ClickHouseSettings } from "../clickhouse/settings.js";
import {
  datasetMetadataFrom,
  readDatasetAggregate,
  readIngestWatermark,
  readOutcomeRowCount,
  readOutcomeWatermark,
  type DatasetMetadata,
  type IngestWatermark,
} from "./dataset.js";
import {
  outcomesByTransaction,
  readLabelInputs,
  readReplicaOutcomes,
  type ReplicaOutcome,
} from "./outcomes.js";
import { derivedRowLabel, toOutcomeEvents } from "../sim/labels.js";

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
  /**
   * Rows in the `transaction_outcomes` replica after `FINAL`.
   *
   * The ledger's source count is what outcome lag is measured against; a
   * duplicate `OutcomeObserved` delivery leaves this count unchanged.
   * Independent of `featureRows`: an outcome can arrive before its feature row
   * and vice versa.
   */
  outcomeRows: number;
  /** Dataset metadata; `null` until the first batch is applied. */
  dataset: DatasetMetadata | null;
  /** Transaction ingest watermark. */
  ingest: IngestWatermark;
  /** Outcome ingest watermark, independent of `ingest`. */
  outcomeIngest: IngestWatermark;
  transactions: AnalyticsTotals;
}

/**
 * Label coverage at the dataset label date (task 5.2a, derived label view).
 *
 * These are the numbers the pre-split `apps/web/src/lib/dataset.ts`
 * (`loadDatasetMetadata`) computed for the dashboard and the data screen: rows
 * that are matured by the 90-day rule at `labelAsOf` and carry a decided label
 * (`bad`/`clean`), out of the dataset's row count. Rows still inside their
 * maturity window are reported as unknown and are never counted as clean.
 *
 * The numbers come from the same derivation the metrics and the optimizer use
 * (`deriveLabels` over the replica plus each row's occurrence time), so the
 * dashboard cannot report coverage that disagrees with a simulation.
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
 * One dashboard "policy case": a story transaction with its derived label view.
 *
 * `riskOutcome`/`riskType`/`outcomeSource`/`labelMaturedAt` come from the shared
 * read-time derivation over the story row's own observations
 * (`src/sim/labels.ts`). `riskScore` is report-only and reported as `0` when the
 * payload carried none, like the simulation responses.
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
  riskScore: number | null;
}

/** Project one stored story row into the response row through the label view. */
export function storyRow(
  source: StoryRowSource,
  labelAsOf: Date,
  outcomes: readonly ReplicaOutcome[] = [],
): StoryRow {
  const occurredAt = new Date(source.occurredAt);
  const label = derivedRowLabel(
    { transactionId: source.transactionId, occurredAt },
    labelAsOf,
    outcomes,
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

/**
 * The label view of a whole dataset: one label per `(transactionId, occurredAt)`
 * pair, derived exactly as the metrics and the optimizer derive it.
 *
 * Used by the data summary's coverage block, which must agree with a simulation
 * over the same dataset and label date.
 */
export function datasetLabels(
  inputs: readonly LabelRowInput[],
  outcomes: readonly ReplicaOutcome[],
  labelAsOf: Date,
): RowLabel[] {
  return deriveLabels(inputs, toOutcomeEvents(outcomes), labelAsOf);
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

/** The dashboard's story sample: newest first, deterministic on a date tie. */
export function selectStoryRowsSql(database: string): string {
  return `
SELECT transaction_id,
       occurred_at,
       employee_name,
       merchant_name,
       merchant_category,
       amount_cents,
       risk_score
  FROM ${qualifiedFeatureTable(database)} FINAL
 WHERE is_story
 ORDER BY occurred_at DESC, transaction_id ASC
 LIMIT {limit:UInt8}
`;
}

interface StoryDbRow {
  transaction_id: string;
  occurred_at: string;
  employee_name: string;
  merchant_name: string;
  merchant_category: string;
  amount_cents: number;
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
    // Four independent reads: the feature aggregate, the transaction watermark,
    // the outcome replica count, and the outcome watermark. The two watermarks
    // are separate rows in separate tables, so neither can mask the other.
    const [aggregate, ingest, outcomeRows, outcomeIngest] = await Promise.all([
      readDatasetAggregate(target),
      readIngestWatermark(target),
      readOutcomeRowCount(target),
      readOutcomeWatermark(target),
    ]);

    return {
      featureRows: aggregate.rowCount,
      outcomeRows,
      dataset: datasetMetadataFrom(aggregate),
      ingest,
      outcomeIngest,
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
    // The aggregate names the dataset (feature version and row count) before the
    // label reads can be scoped to it.
    const aggregate = await readDatasetAggregate(target);
    const featureVersion = aggregate.featureVersion;

    const [stories, labelInputs, outcomes] = await Promise.all([
      target.executor.query<StoryDbRow>(selectStoryRowsSql(target.database), {
        limit: STORY_ROW_LIMIT,
      }),
      featureVersion === null
        ? Promise.resolve<LabelRowInput[]>([])
        : readLabelInputs(target, featureVersion),
      readReplicaOutcomes(target),
    ]);

    const window = labelCoverageWindow(DEFAULT_LABEL_AS_OF.toISOString());
    const byTransaction = outcomesByTransaction(outcomes);

    const labels =
      featureVersion !== null && aggregate.rowCount > 0
        ? labelCoverage(
            window,
            aggregate.rowCount,
            summarizeLabels(datasetLabels(labelInputs, outcomes, window.labelAsOf)).labeled,
          )
        : null;

    const projected = stories.map((story) => {
      const occurredAt = parseClickHouseDateTime(story.occurred_at).toISOString();
      return storyRow(
        {
          transactionId: story.transaction_id,
          occurredAt,
          employeeName: story.employee_name,
          merchantName: story.merchant_name,
          merchantCategory: story.merchant_category,
          amountCents: story.amount_cents,
          riskScore: story.risk_score,
        },
        window.labelAsOf,
        byTransaction.get(story.transaction_id) ?? [],
      );
    });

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
