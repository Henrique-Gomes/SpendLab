/**
 * Analytics truncate for ClickHouse (task 3.2, moved from `db-analytics`;
 * outcome tables in `transaction-outcomes` phase 2).
 *
 * Reset must leave the analytics store as if the pipeline had never run, so the
 * ledger's republished event stream is the only thing that rebuilds it:
 *
 * - `policy_feature_rows` — every feature row, so the stream cannot mix with
 *   rows from the previous seed (or with a transaction the truncated ledger no
 *   longer has);
 * - `transaction_outcomes` — the outcome replica, for the same reason: the
 *   ledger's `transaction_outcomes` source is authoritative and is reseeded
 *   separately;
 * - `ingest_state` — the transaction watermark and processed-event counter, so a
 *   truncate is not reported as a caught-up pipeline with zero events applied;
 * - `outcome_ingest_state` — the independent outcome watermark, cleared in the
 *   same pass so outcome lag is measured from zero after the reset.
 *
 * The dataset metadata is derived from the rows, so it disappears with the
 * feature rows; there is no fifth table to clear.
 *
 * The counts that report what was cleared are read first (with `FINAL`), because
 * `TRUNCATE` reports nothing useful back. ClickHouse `TRUNCATE TABLE` drops the
 * table's parts immediately for a MergeTree, so the next read sees an empty
 * store.
 */

import { createClickHouseConnection } from "../clickhouse/client.js";
import {
  INGEST_STATE_ROW_ID,
  OUTCOME_INGEST_STATE_ROW_ID,
  qualifiedFeatureTable,
  qualifiedIngestStateTable,
  qualifiedOutcomeIngestStateTable,
  qualifiedOutcomeTable,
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
  /** `transaction_outcomes` replica rows removed (after `FINAL`). */
  outcomeRows: number;
  /** `processed_event_count` the truncated transaction watermark had counted. */
  processedEvents: number;
  /** `processed_event_count` the truncated outcome watermark had counted. */
  outcomeProcessedEvents: number;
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

/** `0`/the count of outcome replica rows, deduplicated by `FINAL`. */
export function selectOutcomeRowCountSql(database: string): string {
  return `SELECT count() AS outcome_rows FROM ${qualifiedOutcomeTable(database)} FINAL`;
}

/** The transaction processed-event counter of the watermark about to be truncated. */
export function selectProcessedEventsSql(database: string): string {
  return `
SELECT processed_event_count
  FROM ${qualifiedIngestStateTable(database)} FINAL
 WHERE id = {id:String}
`;
}

/** The outcome processed-event counter of the watermark about to be truncated. */
export function selectOutcomeProcessedEventsSql(database: string): string {
  return `
SELECT processed_event_count
  FROM ${qualifiedOutcomeIngestStateTable(database)} FINAL
 WHERE id = {id:String}
`;
}

/** The truncate statements: one per table, no `CASCADE`, no other store. */
export function truncateStatements(database: string): string[] {
  return [
    `TRUNCATE TABLE IF EXISTS ${qualifiedFeatureTable(database)}`,
    `TRUNCATE TABLE IF EXISTS ${qualifiedOutcomeTable(database)}`,
    `TRUNCATE TABLE IF EXISTS ${qualifiedIngestStateTable(database)}`,
    `TRUNCATE TABLE IF EXISTS ${qualifiedOutcomeIngestStateTable(database)}`,
  ];
}

interface CountRow {
  feature_rows?: number | string;
  outcome_rows?: number | string;
  processed_event_count?: number | string;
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
    const [features, outcomes, processed, outcomeProcessed] = await Promise.all([
      target.executor.query<CountRow>(selectFeatureRowCountSql(target.database)),
      target.executor.query<CountRow>(selectOutcomeRowCountSql(target.database)),
      target.executor.query<CountRow>(selectProcessedEventsSql(target.database), {
        id: INGEST_STATE_ROW_ID,
      }),
      target.executor.query<CountRow>(selectOutcomeProcessedEventsSql(target.database), {
        id: OUTCOME_INGEST_STATE_ROW_ID,
      }),
    ]);

    const cleared: AnalyticsCleared = {
      featureRows: Number(features[0]?.feature_rows ?? 0),
      outcomeRows: Number(outcomes[0]?.outcome_rows ?? 0),
      processedEvents: Number(processed[0]?.processed_event_count ?? 0),
      outcomeProcessedEvents: Number(outcomeProcessed[0]?.processed_event_count ?? 0),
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
