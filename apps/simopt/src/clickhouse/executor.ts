/**
 * The statement/insert seam every ClickHouse read and write goes through.
 *
 * It exists for the same reason the bootstrap's `ClickHouseExecutor` does: the
 * feature store, the analytics reader, the stats reader, and the resetter are
 * unit-tested against a scripted fake (which can emulate `ReplacingMergeTree`
 * `FINAL` semantics) instead of a server, while the service uses one thin
 * adapter over `@clickhouse/client`.
 *
 * The interface is deliberately small. Every statement is written by the module
 * that owns the table, with typed `{name:Type}` parameters; nothing here builds
 * SQL, so no caller can smuggle an identifier into a query.
 */

import type { ClickHouseClient } from "@clickhouse/client";

/** The three operations the analytics store needs. */
export interface ClickHouseQueryExecutor {
  /** Run a `SELECT` and return its `JSONEachRow` rows. */
  query<Row>(statement: string, params?: Record<string, unknown>): Promise<Row[]>;
  /** Append rows to a table with `JSONEachRow`. */
  insert(table: string, rows: readonly Record<string, unknown>[]): Promise<void>;
  /** Run a statement whose response is not read (`TRUNCATE TABLE`, …). */
  command(statement: string): Promise<void>;
}

/** Adapt a live `ClickHouseClient` to {@link ClickHouseQueryExecutor}. */
export function createClickHouseQueryExecutor(
  client: ClickHouseClient,
): ClickHouseQueryExecutor {
  return {
    async query<Row>(
      statement: string,
      params?: Record<string, unknown>,
    ): Promise<Row[]> {
      const result = await client.query({
        query: statement,
        ...(params === undefined ? {} : { query_params: params }),
        format: "JSONEachRow",
      });
      return (await result.json<Row>()) as Row[];
    },

    async insert(table: string, rows: readonly Record<string, unknown>[]): Promise<void> {
      if (rows.length === 0) {
        return;
      }
      await client.insert({
        table,
        values: rows,
        format: "JSONEachRow",
      });
    },

    async command(statement: string): Promise<void> {
      await client.command({ query: statement });
    },
  };
}

/**
 * An executor that resolves its client on the first statement.
 *
 * The service never connects at construction — a missing `CLICKHOUSE_URL` must
 * be a health answer and a 503, not a boot failure — so the factories below hand
 * this wrapper to their readers instead of building a client eagerly.
 */
export function createLazyClickHouseExecutor(
  getClient: () => ClickHouseClient,
): ClickHouseQueryExecutor {
  let executor: ClickHouseQueryExecutor | undefined;
  function resolve(): ClickHouseQueryExecutor {
    executor ??= createClickHouseQueryExecutor(getClient());
    return executor;
  }
  // Every method is `async` on purpose: `resolve()` throws when the URL is
  // unset, and a synchronous throw inside `Promise.all([...])` would abandon the
  // sibling promises (an unhandled rejection). Rejections are handled.
  return {
    async query<Row>(statement: string, params?: Record<string, unknown>): Promise<Row[]> {
      return resolve().query<Row>(statement, params);
    },
    async insert(table: string, rows: readonly Record<string, unknown>[]): Promise<void> {
      return resolve().insert(table, rows);
    },
    async command(statement: string): Promise<void> {
      return resolve().command(statement);
    },
  };
}

/**
 * The target of every analytics statement: an executor plus the database whose
 * `policy_feature_rows` / `ingest_state` tables it reads.
 *
 * The database is part of the value so no module has to re-validate it and no
 * caller can pass a different one to one query and another to the next.
 */
export interface ClickHouseAnalyticsTarget {
  executor: ClickHouseQueryExecutor;
  /** Validated database name (see `assertDatabaseIdentifier`). */
  database: string;
}
