/**
 * ClickHouse feature-row persistence for the ingestion consumer (task 2.1).
 *
 * The consumer kept its ordered micro-batches and its drop rules; only the sink
 * changed. One `applyBatch` does, per feature version touched by the batch:
 *
 * 1. **Read the persisted rows** of the feature version from
 *    `policy_feature_rows` with `FINAL`, so a duplicate delivery that is still
 *    waiting for a background merge collapses before it is recomputed.
 * 2. **Overlay the batch** on them by `transactionId`: the payload columns are
 *    exactly what the `TransactionCreated` v1 event decides (identity, amount,
 *    time, employee/department and merchant attributes, the story flag, and the
 *    event-provided label and risk-engine fields). Labels are never derived here.
 * 3. **Recompute the full feature set** with the shared reference algorithm
 *    (`planFeatureRecompute` → `@spendlab/domain/features`), from the merged
 *    rows in reference order — the same computation the Postgres store ran, so
 *    parity is preserved exactly.
 * 4. **Append every recomputed row** to `policy_feature_rows` in batches. The
 *    table is a `ReplacingMergeTree` ordered by `(feature_version,
 *    transaction_id)`, so a redelivery collapses to one logical row and every
 *    read (`FINAL`) sees the newest write — which is always the recomputed one,
 *    because the whole set is appended after the merge step.
 * 5. **Write the ingest watermark** to `ingest_state` last, so a failure before
 *    it leaves the watermark behind and lag visible.
 *
 * What this store intentionally does not do:
 *
 * - no retry, outbox, DLQ, or backoff. A failed batch throws; the consumer fails
 *   its jobs (`retryLimit: 0`) and keeps going. Loss is accepted;
 * - no policy evaluation. The label and risk-engine columns come from the event
 *   payload verbatim;
 * - no cross-table transaction. ClickHouse has none; the rows are derived and a
 *   re-drain rebuilds them.
 */

import type { ComputedFeatures } from "@spendlab/domain/features";
import { formatClickHouseDateTime, fromClickHouseFeatureRow, toClickHouseFeatureRow, type ClickHouseStoredFeatureRow } from "../clickhouse/mapper.js";
import {
  FEATURE_ROW_COLUMNS,
  INGEST_STATE_ROW_ID,
  qualifiedFeatureTable,
  qualifiedIngestStateTable,
} from "../clickhouse/ddl.js";
import { createClickHouseConnection } from "../clickhouse/client.js";
import {
  createClickHouseQueryExecutor,
  type ClickHouseQueryExecutor,
} from "../clickhouse/executor.js";
import { CLICKHOUSE_URL_VAR, type ClickHouseSettings } from "../clickhouse/settings.js";
import { planFeatureRecompute, type StoredFeatureRow } from "./feature-pipeline.js";
import type { FeatureRowInput } from "./feature-row.js";
import type { FeatureStore, FeatureStoreLogger, IngestProgress } from "./store.js";

/** Rows per `INSERT`: one request per 5,000 rows keeps a batch off the wire. */
export const CLICKHOUSE_INSERT_CHUNK_SIZE = 5_000;

/** Column list of a feature read: the write columns, never `created_at`. */
const FEATURE_COLUMNS = FEATURE_ROW_COLUMNS.map((column) => column.name).join(",\n       ");

/** Read every stored row of one feature version, deduplicated by `FINAL`. */
export function selectFeatureVersionSql(database: string): string {
  return `
SELECT ${FEATURE_COLUMNS}
  FROM ${qualifiedFeatureTable(database)} FINAL
 WHERE feature_version = {featureVersion:String}
`;
}

/** Read the singleton ingest watermark, deduplicated by `FINAL`. */
export function selectIngestStateSql(database: string): string {
  return `
SELECT last_processed_event_at,
       processed_event_count,
       last_event_id,
       updated_at
  FROM ${qualifiedIngestStateTable(database)} FINAL
 WHERE id = {id:String}
`;
}

interface IngestStateRow {
  last_processed_event_at: string;
  processed_event_count: number;
  last_event_id: string;
  updated_at: string;
}

/** The event-side payload columns, regrouped for the planner. */
function toStoredRow(row: FeatureRowInput): StoredFeatureRow {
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

/** `computed` over the payload row: the event decides the payload, the pipeline the features. */
function toRecomputedRow(row: FeatureRowInput, features: ComputedFeatures): FeatureRowInput {
  return {
    ...row,
    hourOfDay: features.hourOfDay,
    dayOfWeek: features.dayOfWeek,
    isWeekend: features.isWeekend,
    employeeDailySpendCents: features.employeeDailySpendCents,
    employeeMonthlySpendCents: features.employeeMonthlySpendCents,
    departmentMonthlySpendCents: features.departmentMonthlySpendCents,
    employeeCategoryMonthlySpendCents: features.employeeCategoryMonthlySpendCents,
    employeeTxnCount24h: features.employeeTxnCount24h,
    employeeTxnCount7d: features.employeeTxnCount7d,
    employeeMerchantTxnCount30d: features.employeeMerchantTxnCount30d,
    duplicateCount48h: features.duplicateCount48h,
    amountZscore: features.amountZscore,
    isNewMerchant: features.isNewMerchant,
    countryMismatch: features.countryMismatch,
  };
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

export interface ClickHouseFeatureStoreOptions {
  /** `CLICKHOUSE_URL`/database/user/password; `url: undefined` disables the store. */
  settings: ClickHouseSettings;
  logger?: FeatureStoreLogger;
  /** Rows per insert; defaults to {@link CLICKHOUSE_INSERT_CHUNK_SIZE}. */
  insertChunkSize?: number;
  /** Test seam: a scripted executor; defaults to a live client on `settings`. */
  executor?: ClickHouseQueryExecutor;
}

/**
 * Create the ClickHouse-backed feature store.
 *
 * Nothing connects until the first `applyBatch`, so a service without a
 * ClickHouse URL still boots and reports the store down through `/health`
 * instead of failing to start.
 */
export function createClickHouseFeatureStore(
  options: ClickHouseFeatureStoreOptions,
): FeatureStore {
  const { settings, logger } = options;
  const insertChunkSize = options.insertChunkSize ?? CLICKHOUSE_INSERT_CHUNK_SIZE;
  const connection = options.executor === undefined
    ? createClickHouseConnection(settings, { application: "spendlab-simopt-ingest" })
    : undefined;
  const injected = options.executor;

  function executor(): ClickHouseQueryExecutor {
    if (injected !== undefined) {
      return injected;
    }
    return createClickHouseQueryExecutor(connection!.get());
  }

  async function readFeatureVersion(featureVersion: string): Promise<Map<string, FeatureRowInput>> {
    const rows = await executor().query<ClickHouseStoredFeatureRow>(
      selectFeatureVersionSql(settings.database),
      { featureVersion },
    );
    return new Map(
      rows.map((row) => {
        const mapped = fromClickHouseFeatureRow(row);
        return [mapped.transactionId, mapped];
      }),
    );
  }

  async function readIngestState(): Promise<IngestStateRow | null> {
    const [row] = await executor().query<IngestStateRow>(selectIngestStateSql(settings.database), {
      id: INGEST_STATE_ROW_ID,
    });
    return row ?? null;
  }

  async function writeIngestState(progress: IngestProgress): Promise<void> {
    const current = await readIngestState();
    const currentAt = current === null ? undefined : new Date(`${current.last_processed_event_at.replace(" ", "T")}Z`);
    const currentCount = current === null ? 0 : Number(current.processed_event_count);

    // Same monotonic contract the Postgres `IngestState` upsert had: the
    // watermark keeps the newest publication time, the counter only adds, and
    // `lastEventId` moves together with the watermark (a tie goes to the newer
    // batch, which is the `>=` in the old `CASE`).
    const advances =
      currentAt === undefined || progress.lastProcessedEventAt.getTime() >= currentAt.getTime();
    const nextAt =
      advances || currentAt === undefined ? progress.lastProcessedEventAt : currentAt;
    const nextEventId =
      advances || current === null ? progress.lastEventId : current.last_event_id;
    const next: IngestStateRow & { id: string } = {
      // The singleton key is written explicitly: ClickHouse fills a missing
      // column with its type default (`''`), which would make the row invisible
      // to the `WHERE id = 'current'` read.
      id: INGEST_STATE_ROW_ID,
      last_processed_event_at: formatClickHouseDateTime(nextAt),
      processed_event_count: currentCount + progress.processedCount,
      last_event_id: nextEventId,
      updated_at: formatClickHouseDateTime(new Date()),
    };

    await executor().insert(qualifiedIngestStateTable(settings.database), [
      next as unknown as Record<string, unknown>,
    ]);
  }

  async function applyBatch(
    rows: readonly FeatureRowInput[],
    progress: IngestProgress,
  ): Promise<void> {
    if (rows.length === 0) {
      return;
    }
    const featureVersions = [...new Set(rows.map((row) => row.featureVersion))];

    for (const featureVersion of featureVersions) {
      const merged = await readFeatureVersion(featureVersion);
      for (const row of rows) {
        if (row.featureVersion === featureVersion) {
          merged.set(row.transactionId, row);
        }
      }

      const plan = planFeatureRecompute(
        featureVersion,
        [...merged.values()].map(toStoredRow),
      );

      // Append the recomputed rows whose state moved: every row of this batch
      // (its payload columns changed, and its stored no-history columns must be
      // replaced) plus every persisted row whose computed features moved inside
      // the batch's windows. The table key collapses a redelivery, and the newest
      // append is always the recomputed one, so `FINAL` never returns a
      // placeholder. Rows whose payload and features did not change are not
      // re-appended: their stored row is already the recomputed one.
      const batchIds = new Set(
        rows
          .filter((row) => row.featureVersion === featureVersion)
          .map((row) => row.transactionId),
      );
      const changedIds = new Set(plan.updates.map((update) => update.transactionId));
      const appended = plan.computed.flatMap(({ transactionId, features }) => {
        if (!batchIds.has(transactionId) && !changedIds.has(transactionId)) {
          return [];
        }
        const row = merged.get(transactionId);
        return row === undefined ? [] : [toRecomputedRow(row, features)];
      });
      for (const chunk of chunks(appended, insertChunkSize)) {
        await executor().insert(
          qualifiedFeatureTable(settings.database),
          chunk.map(toClickHouseFeatureRow) as unknown as Record<string, unknown>[],
        );
      }

      logger?.debug?.(
        {
          featureVersion,
          rows: plan.rowCount,
          updated: plan.updates.length,
          appended: appended.length,
          fingerprint: plan.meta.fingerprint,
        },
        "feature pipeline recomputed the ClickHouse rows",
      );
    }

    await writeIngestState(progress);
  }

  async function close(): Promise<void> {
    await connection?.close();
  }

  return {
    configured:
      injected !== undefined ||
      (settings.url !== undefined && settings.url.length > 0),
    envVar: CLICKHOUSE_URL_VAR,
    applyBatch,
    close,
  };
}
