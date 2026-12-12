/**
 * ClickHouse reads for simulation, evaluation, and optimization (task 2.2;
 * outcome replica reads in `transaction-outcomes` phase 3).
 *
 * The reader selects feature rows by the dataset's `featureVersion` and an
 * `occurredAt` window, exactly as the Postgres adapter did:
 *
 * - `asOf` defaults to the dataset's last transaction (the newest `occurredAt`);
 * - `to` defaults to `asOf` and is capped at it, so a `to` after the dataset end
 *   cannot include rows `asOf` excluded;
 * - `from` is optional and inclusive;
 * - rows are ordered by occurrence time ascending, transaction id breaking ties
 *   (`orderFeatureRows`), so the evaluation order is a property of the data and
 *   not of the storage.
 *
 * Every read uses `FINAL`. `policy_feature_rows` is a `ReplacingMergeTree` and
 * the consumer appends a feature version repeatedly, so a read without `FINAL`
 * would see duplicate deliveries until a background merge collapsed them. The
 * deduplicated view is the analytics state decisions are made from.
 *
 * The same holds for the `transaction_outcomes` replica, which
 * {@link AnalyticsReader.loadOutcomeRows}/{@link AnalyticsReader.findOutcomeRows}
 * read with `FINAL` and hand to the label view. One read per request is enough:
 * the replica is bounded by the dataset (~20k observations for 30k transactions),
 * and the join by transaction id happens in memory in `src/sim/labels.ts`.
 *
 * The dataset metadata is derived from the rows themselves
 * (`src/analytics/dataset.ts`): there is no `FeatureMeta` table any more.
 */

import { DEFAULT_LABEL_AS_OF } from "@spendlab/domain/labels";
import { readReplicaOutcomes } from "../analytics/outcomes.js";
import { createClickHouseConnection } from "../clickhouse/client.js";
import { FEATURE_ROW_COLUMNS, qualifiedFeatureTable } from "../clickhouse/ddl.js";
import {
  createLazyClickHouseExecutor,
  type ClickHouseAnalyticsTarget,
  type ClickHouseQueryExecutor,
} from "../clickhouse/executor.js";
import {
  formatClickHouseDateTime,
  fromClickHouseFeatureRow,
  parseClickHouseDateTime,
  type ClickHouseStoredFeatureRow,
} from "../clickhouse/mapper.js";
import { CLICKHOUSE_URL_VAR, type ClickHouseSettings } from "../clickhouse/settings.js";
import {
  datasetMetadataFrom,
  readDatasetAggregate,
} from "../analytics/dataset.js";
import type {
  AnalyticsReader,
  FeatureMetaRow,
  FeatureRow,
  FeatureRowQuery,
  FeatureRowsResult,
  OutcomeRow,
} from "./types.js";

/** Minimal logger seam; `app.log` satisfies it. */
export interface AnalyticsReaderLogger {
  error(context: Record<string, unknown>, message: string): void;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The evaluation order: occurrence time ascending, transaction id breaking ties.
 *
 * The reference pipeline sorts the dataset with the same comparator
 * (`computeFeatureRows` in `@spendlab/domain/features`, `occurredAt` then
 * `transactionId.localeCompare`), and the ledger's fingerprint edges use the same
 * tiebreak, so a replay walks the rows in the dataset's own order.
 *
 * The tiebreak is not decoration: `occurredAt` is not unique — 1,542 of the
 * seeded timestamps carry more than one transaction — and a database `ORDER BY`
 * on a non-unique column leaves the order of equal keys to the plan. A reseed
 * rewrites the table, so the same 30,010 rows came back with tied transactions
 * swapped and the decision array changed position between two otherwise
 * identical replays. Sorting here makes the order a property of the data, not of
 * the storage engine. ClickHouse's `ORDER BY occurred_at, transaction_id` gives
 * the same order; this pass is the contract, the SQL order only pages the rows.
 */
export function orderFeatureRows<T extends { occurredAt: Date; transactionId: string }>(
  rows: readonly T[],
): T[] {
  return [...rows].sort(
    (left, right) =>
      left.occurredAt.getTime() - right.occurredAt.getTime() ||
      left.transactionId.localeCompare(right.transactionId),
  );
}

/** Column list of every feature read: the write columns plus `created_at`. */
const SELECT_COLUMNS = [
  ...FEATURE_ROW_COLUMNS.map((column) => column.name),
  "created_at",
].join(",\n       ");

/** Rows of one feature version inside the cutoff, in reference order. */
export function selectFeatureRowsSql(database: string, withFrom: boolean): string {
  return `
SELECT ${SELECT_COLUMNS}
  FROM ${qualifiedFeatureTable(database)} FINAL
 WHERE feature_version = {featureVersion:String}
   AND occurred_at <= {upper:DateTime64(3, 'UTC')}
   ${withFrom ? "AND occurred_at >= {from:DateTime64(3, 'UTC')}" : ""}
 ORDER BY occurred_at ASC, transaction_id ASC
`;
}

/** One transaction across feature versions: the newest version wins. */
export function selectFeatureRowSql(database: string): string {
  return `
SELECT ${SELECT_COLUMNS}
  FROM ${qualifiedFeatureTable(database)} FINAL
 WHERE transaction_id = {transactionId:String}
 ORDER BY feature_version DESC
 LIMIT 1
`;
}

/** Map a stored ClickHouse row to the service's feature-row shape. */
export function toFeatureRow(row: ClickHouseStoredFeatureRow): FeatureRow {
  return {
    ...fromClickHouseFeatureRow(row),
    createdAt:
      row.created_at === undefined
        ? new Date(0)
        : parseClickHouseDateTime(row.created_at),
  };
}

/** The dataset identity as the reader reports it, or `null` for an empty store. */
function toFeatureMeta(aggregate: Awaited<ReturnType<typeof readDatasetAggregate>>): FeatureMetaRow | null {
  const metadata = datasetMetadataFrom(aggregate);
  if (metadata === null) {
    return null;
  }
  return {
    featureVersion: metadata.featureVersion,
    fingerprint: metadata.fingerprint,
    rowCount: metadata.rowCount,
    lastTransactionAt:
      metadata.lastTransactionAt === null ? null : new Date(metadata.lastTransactionAt),
    labelAsOf: DEFAULT_LABEL_AS_OF,
  };
}

export interface ClickHouseAnalyticsReaderOptions {
  /** `CLICKHOUSE_URL`/database/user/password; `url: undefined` keeps it unconfigured. */
  settings: ClickHouseSettings;
  logger?: AnalyticsReaderLogger;
  /** Test seam: a scripted executor; defaults to a live client on `settings`. */
  executor?: ClickHouseQueryExecutor;
}

/**
 * Create the ClickHouse-backed analytics reader.
 *
 * The client is created on first use (never at construction), so building the
 * service is side-effect free and a dead store is reported by the route that
 * needed it.
 */
export function createClickHouseAnalyticsReader(
  options: ClickHouseAnalyticsReaderOptions,
): AnalyticsReader {
  const { settings, logger } = options;
  const connection = options.executor === undefined
    ? createClickHouseConnection(settings, { application: "spendlab-simopt-read" })
    : undefined;
  const target: ClickHouseAnalyticsTarget = {
    database: settings.database,
    executor:
      options.executor ?? createLazyClickHouseExecutor(() => connection!.get()),
  };

  async function findFeatureMeta(): Promise<FeatureMetaRow | null> {
    return toFeatureMeta(await readDatasetAggregate(target));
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

    const asOf = options.asOf ?? meta.lastTransactionAt ?? new Date();
    const to = options.to ?? asOf;
    // The pre-split simulator capped `to` at `asOf`; preserve that so an
    // out-of-range `to` cannot widen the read past the requested cutoff.
    const upper = to.getTime() < asOf.getTime() ? to : asOf;
    const from = options.from;

    const rows = await target.executor.query<ClickHouseStoredFeatureRow>(
      selectFeatureRowsSql(target.database, from !== undefined),
      {
        featureVersion: meta.featureVersion,
        upper: formatClickHouseDateTime(upper),
        ...(from === undefined ? {} : { from: formatClickHouseDateTime(from) }),
      },
    );

    return { meta, rows: orderFeatureRows(rows.map(toFeatureRow)) };
  }

  async function findFeatureRow(transactionId: string): Promise<FeatureRow | null> {
    const [row] = await target.executor.query<ClickHouseStoredFeatureRow>(
      selectFeatureRowSql(target.database),
      { transactionId },
    );
    return row === undefined ? null : toFeatureRow(row);
  }

  async function loadOutcomeRows(): Promise<OutcomeRow[]> {
    return readReplicaOutcomes(target);
  }

  async function findOutcomeRows(transactionId: string): Promise<OutcomeRow[]> {
    return readReplicaOutcomes(target, { transactionIds: [transactionId] });
  }

  async function close(): Promise<void> {
    await connection?.close().catch((error: unknown) => {
      logger?.error({ err: describeError(error) }, "analytics read client could not be closed");
    });
  }

  return {
    configured:
      options.executor !== undefined ||
      (settings.url !== undefined && settings.url.length > 0),
    envVar: CLICKHOUSE_URL_VAR,
    getFeatureMeta,
    findFeatureMeta,
    loadFeatureRows,
    findFeatureRow,
    loadOutcomeRows,
    findOutcomeRows,
    close,
  };
}
