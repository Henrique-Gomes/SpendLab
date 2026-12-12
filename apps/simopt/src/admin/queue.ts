/**
 * Queue purge for `db-queue`: empty both ingestion queues.
 *
 * Both ledger queues are emptied: `transaction-created` (one event per committed
 * transaction) and `outcome-observed` (one event per committed outcome). Simopt
 * connects to `db-queue` for queue operations only (no ledger, control, or
 * analytics data lives there), and `POST /admin/drain` / `POST /admin/reset` are
 * those operations. Reset calls this **before** it truncates analytics and before
 * it asks the ledger to reseed, so the events the previous seed or feedback
 * published cannot reach the truncated analytics store.
 *
 * The ledger's own reset purges the queues again as its step 2, so the events that
 * survive are exactly the ones its reseed publishes. Two purges, one owner each:
 * simopt clears what is queued *now*, the ledger clears whatever is left before
 * it republishes.
 *
 * The delete goes through pg-boss (`deleteAllJobs`) rather than a hand-written
 * `DELETE`: pg-boss owns the `pgboss` schema and its cached queue counters, and
 * its purge truncates the queue table and zeroes them in one step. That call
 * reports no count for a partitioned queue, so the queued totals are read first
 * with `count(*)` on `pgboss.job` — after `start()`, because a fresh `db-queue`
 * only has that table once pg-boss has migrated its schema.
 *
 * Unlike the publisher this one rejects: a purge that could not connect, count,
 * or delete must fail the drain/reset instead of pretending the queue was
 * emptied.
 */

import { Pool } from "pg";
import { PgBoss, type ConstructorOptions, type Queue, type StopOptions } from "pg-boss";
import {
  QUEUE_CONNECTION_TIMEOUT_MS,
  QUEUE_SCHEMA,
  QUEUE_STATEMENT_TIMEOUT_MS,
  QUEUE_STOP_TIMEOUT_MS,
  TRANSACTION_QUEUE_OPTIONS,
} from "../ingest/consumer.js";
import { TRANSACTION_CREATED_QUEUE } from "../ingest/event.js";
import { OUTCOME_OBSERVED_QUEUE } from "../ingest/outcome-event.js";

/** Application name reported by the purge connections. */
export const QUEUE_ADMIN_APPLICATION_NAME = "spendlab-simopt-queue-admin";

/** The slice of pg-boss the purger uses; narrowed so tests can replace it. */
export interface QueueAdminClient {
  start(): Promise<unknown>;
  createQueue(name: string, options?: Omit<Queue, "name">): Promise<void>;
  deleteAllJobs(name?: string): Promise<number | null>;
  stop(options?: StopOptions): Promise<void>;
  on(event: "error", handler: (error: unknown) => void): unknown;
}

/** What a purge removed from each ledger queue. */
export interface PurgedQueues {
  /** `transaction-created` jobs removed. */
  transactions: number;
  /** `outcome-observed` jobs removed. */
  outcomes: number;
}

/** Purge seam: empty both ingestion queues and report how many jobs they held. */
export interface QueuePurger {
  /**
   * Delete every job of both ingestion queues.
   *
   * Returns the number of rows the `pgboss.job` table held for each queue before
   * the purge. That is not exactly "pending events": pg-boss keeps completed jobs
   * in the queue table until its maintenance archives them, so the numbers include
   * history as well as work that had not been consumed. They are the same counts
   * the ledger's own purger reports, and they are what the purge removed either
   * way.
   */
  purge(): Promise<PurgedQueues>;
  close(): Promise<void>;
}

export interface QueuePurgerLogger {
  error(context: Record<string, unknown>, message: string): void;
}

export interface QueuePurgerOptions {
  /** `QUEUE_DATABASE_URL`; `undefined` means the queue is unconfigured. */
  queueDatabaseUrl: string | undefined;
  logger?: QueuePurgerLogger;
  /** Test seam: replace the pg-boss client factory. */
  createClient?: (connectionString: string) => QueueAdminClient;
  /** Test seam: replace the "how many jobs are queued" read. */
  countJobs?: (connectionString: string, queueName: string) => Promise<number>;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Count the queued jobs of one ledger queue.
 *
 * One short-lived connection per purge: the purge is a rare operator action, so
 * a pool that lives for the process lifetime would be idle capacity.
 */
async function countQueuedJobs(connectionString: string, queueName: string): Promise<number> {
  const pool = new Pool({
    connectionString,
    application_name: QUEUE_ADMIN_APPLICATION_NAME,
    max: 1,
    connectionTimeoutMillis: QUEUE_CONNECTION_TIMEOUT_MS,
    query_timeout: QUEUE_STATEMENT_TIMEOUT_MS,
  });

  try {
    const { rows } = await pool.query<{ queued: number }>(
      `SELECT count(*)::int AS queued FROM ${QUEUE_SCHEMA}.job WHERE name = $1`,
      [queueName],
    );
    return rows[0]?.queued ?? 0;
  } finally {
    await pool.end();
  }
}

/**
 * Production client: a pg-boss instance that only administers the queue.
 *
 * Supervision, schedules, and the instance registry are off: this client never
 * works a job, it only migrates the schema (on `start`, which a fresh queue
 * needs) and truncates the ingestion queue.
 */
function createPgBossAdminClient(connectionString: string): QueueAdminClient {
  const options: ConstructorOptions = {
    connectionString,
    schema: QUEUE_SCHEMA,
    application_name: QUEUE_ADMIN_APPLICATION_NAME,
    max: 1,
    connectionTimeoutMillis: QUEUE_CONNECTION_TIMEOUT_MS,
    options: `-c statement_timeout=${QUEUE_STATEMENT_TIMEOUT_MS}`,
    supervise: false,
    schedule: false,
    registerInstance: false,
  };
  const boss = new PgBoss(options);

  return {
    start: async () => {
      await boss.start();
    },
    createQueue: async (name, queueOptions) => {
      await boss.createQueue(name, queueOptions);
    },
    deleteAllJobs: async (name) => boss.deleteAllJobs(name),
    stop: async (stopOptions) => {
      await boss.stop(stopOptions);
    },
    on: (event, handler) => boss.on(event, handler),
  };
}

interface Connection {
  client: QueueAdminClient;
  ready: Promise<QueueAdminClient>;
}

/**
 * Create the queue purger.
 *
 * Nothing connects until `purge()`; a missing or unreachable queue fails the
 * purge, which the reset reports as a 500.
 */
export function createQueuePurger(options: QueuePurgerOptions): QueuePurger {
  const { queueDatabaseUrl, logger } = options;
  const createClient = options.createClient ?? createPgBossAdminClient;
  const countJobs = options.countJobs ?? countQueuedJobs;

  let connection: Connection | undefined;

  /** The configured queue URL, or an error naming the missing variable. */
  function requireUrl(): string {
    if (queueDatabaseUrl === undefined || queueDatabaseUrl.length === 0) {
      throw new Error("QUEUE_DATABASE_URL is not set");
    }
    return queueDatabaseUrl;
  }

  function connect(url: string): Promise<QueueAdminClient> {
    if (connection !== undefined) {
      return connection.ready;
    }

    const client = createClient(url);
    client.on("error", (error: unknown) => {
      logger?.error({ err: describeError(error) }, "queue admin client reported an error");
    });

    const ready = (async () => {
      await client.start();
      // Idempotent in pg-boss. It guarantees both queues exist, because
      // `deleteAllJobs` throws for an unknown queue, and it is what creates the
      // `pgboss` schema on a never-used `db-queue`.
      await client.createQueue(TRANSACTION_CREATED_QUEUE, TRANSACTION_QUEUE_OPTIONS);
      await client.createQueue(OUTCOME_OBSERVED_QUEUE, TRANSACTION_QUEUE_OPTIONS);
      return client;
    })();

    const current: Connection = { client, ready };
    ready.catch(() => {
      // Drop a half-open client so the next purge reconnects.
      if (connection === current) {
        connection = undefined;
      }
      void client.stop({ graceful: false }).catch((error: unknown) => {
        logger?.error({ err: describeError(error) }, "queue admin client could not be stopped");
      });
    });
    connection = current;

    return ready;
  }

  return {
    async purge(): Promise<PurgedQueues> {
      const url = requireUrl();
      const client = await connect(url);
      // Count first: pg-boss reports no count for a partitioned queue.
      const transactions = await countJobs(url, TRANSACTION_CREATED_QUEUE);
      const outcomes = await countJobs(url, OUTCOME_OBSERVED_QUEUE);
      await client.deleteAllJobs(TRANSACTION_CREATED_QUEUE);
      await client.deleteAllJobs(OUTCOME_OBSERVED_QUEUE);
      return { transactions, outcomes };
    },

    async close(): Promise<void> {
      const current = connection;
      connection = undefined;
      if (current === undefined) {
        return;
      }
      await current.client.stop({ graceful: false, timeout: QUEUE_STOP_TIMEOUT_MS }).catch((error: unknown) => {
        logger?.error({ err: describeError(error) }, "queue admin client could not be stopped");
      });
    },
  };
}
