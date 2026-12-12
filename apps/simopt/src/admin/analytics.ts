/**
 * Analytics truncate for ClickHouse (task 3.2, moved from `db-analytics`).
 *
 * Reset must leave the analytics store as if the pipeline had never run, so the
 * ledger's republished event stream is the only thing that rebuilds it:
 *
 * - `policy_feature_rows` — every feature row, so the stream cannot mix with
 *   rows from the previous seed (or with a transaction the truncated ledger no
 *   longer has);
 * - `ingest_state` — the watermark and the processed-event counter, so a
 *   truncate is not reported as a caught-up pipeline with zero events applied.
 *
 * The dataset metadata is derived from the rows since task 2.3, so it disappears
 * with the feature rows; there is no third table to clear.
 *
 * The two counts that report what was cleared are read first (with `FINAL`),
 * because `TRUNCATE` reports nothing useful back. ClickHouse `TRUNCATE TABLE`
 * drops the table's parts immediately for a MergeTree, so the next read sees an
 * empty store.
 */

import { createClickHouseConnection } from "../clickhouse/client.js";
import {
  INGEST_STATE_ROW_ID,
  qualifiedFeatureTable,
  qualifiedIngestStateTable,
} from "../clickhouse/ddl.js";
import {
  createLazyClickHouseExecutor,
  type ClickHouseAnalyticsTarget,
  type ClickHouseQueryExecutor,
} from "../clickhouse/executor.js";
import { CLICKHOUSE_URL_VAR, type ClickHouseSettings } from "../clickhouse/settings.js";

/** What the truncate removed, read before the tables were emptied. */
export interface AnalyticsCleared {
  /** `policy_feature_rows` rows removed (after `FINAL`). */
  featureRows: number;
  /** `processed_event_count` the truncated watermark had counted. */
  processedEvents: number;
}

/** The truncate seam the reset depends on. */
export interface AnalyticsResetter {
  truncate(): Promise<AnalyticsCleared>;
  close(): Promise<void>;
}

export interface ClickHouseAnalyticsResetterOptions {
  /** `CLICKHOUSE_URL`/database/user/password; `url: undefined` fails when it runs. */
  settings: ClickHouseSettings;
  /** Test seam: a scripted executor; defaults to a live client on `settings`. */
  executor?: ClickHouseQueryExecutor;
}

/** `0`/the count of feature rows the store holds, deduplicated by `FINAL`. */
export function selectFeatureRowCountSql(database: string): string {
  return `SELECT count() AS feature_rows FROM ${qualifiedFeatureTable(database)} FINAL`;
}

/** The processed-event counter of the truncated watermark. */
export function selectProcessedEventsSql(database: string): string {
  return `
SELECT processed_event_count
  FROM ${qualifiedIngestStateTable(database)} FINAL
 WHERE id = {id:String}
`;
}

/** The truncate statements: one per table, no `CASCADE`, no other store. */
export function truncateStatements(database: string): string[] {
  return [
    `TRUNCATE TABLE IF EXISTS ${qualifiedFeatureTable(database)}`,
    `TRUNCATE TABLE IF EXISTS ${qualifiedIngestStateTable(database)}`,
  ];
}

interface CountRow {
  feature_rows: number | string;
}

interface ProcessedRow {
  processed_event_count: number | string;
}

/**
 * Create the analytics resetter.
 *
 * The client is created on first use, so a service with a missing ClickHouse URL
 * still boots; the truncate fails when it runs, and the reset reports a 500
 * instead of claiming a clean store.
 */
export function createClickHouseAnalyticsResetter(
  options: ClickHouseAnalyticsResetterOptions,
): AnalyticsResetter {
  const { settings } = options;
  const connection = options.executor === undefined
    ? createClickHouseConnection(settings, { application: "spendlab-simopt-reset" })
    : undefined;
  const target: ClickHouseAnalyticsTarget = {
    database: settings.database,
    executor:
      options.executor ?? createLazyClickHouseExecutor(() => connection!.get()),
  };

  async function truncate(): Promise<AnalyticsCleared> {
    const [counts, processed] = await Promise.all([
      target.executor.query<CountRow>(selectFeatureRowCountSql(target.database)),
      target.executor.query<ProcessedRow>(selectProcessedEventsSql(target.database), {
        id: INGEST_STATE_ROW_ID,
      }),
    ]);

    const cleared: AnalyticsCleared = {
      featureRows: Number(counts[0]?.feature_rows ?? 0),
      processedEvents: Number(processed[0]?.processed_event_count ?? 0),
    };

    for (const statement of truncateStatements(target.database)) {
      await target.executor.command(statement);
    }
    return cleared;
  }

  return {
    truncate,
    close: () => connection?.close() ?? Promise.resolve(),
  };
}

/** The environment variable the reset names when ClickHouse is unset. */
export const ANALYTICS_RESET_ENV_VAR = CLICKHOUSE_URL_VAR;
