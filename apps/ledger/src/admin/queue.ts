/**
 * Queue admin for `db-queue`: purge every ingestion event.
 *
 * Both ledger queues are emptied: `transaction-created` (one event per committed
 * transaction) and `outcome-observed` (one event per committed outcome).
 * `POST /admin/reset` calls this before it reseeds, so the queues hold exactly
 * the events the reseed publishes afterwards. It is the only place the ledger
 * deletes queue state; ingestion and feedback only ever insert.
 *
 * The delete goes through pg-boss (`deleteAllJobs`) instead of a hand-written
 * `DELETE`: pg-boss owns the `pgboss` schema and its cached queue counters, and
 * its own purge truncates the queue table and zeroes those counters in one step.
 * That call reports no count for a partitioned queue, so the purged total is
 * read first with a plain `count(*)` on `pgboss.job`.
 *
 * A missing `QUEUE_DATABASE_URL` or an unreachable `db-queue` fails the purge
 * with an error — reset turns that into a 500 instead of pretending the queue
 * was emptied.
 */

import { Pool } from "pg";
import { PgBoss, type ConstructorOptions, type Queue, type StopOptions } from "pg-boss";
import {
  QUEUE_CONNECTION_TIMEOUT_MS,
  QUEUE_SCHEMA,
  QUEUE_STATEMENT_TIMEOUT_MS,
  TRANSACTION_QUEUE_OPTIONS,
  type PublisherLogger,
} from "../events/publisher.js";
import { OUTCOME_OBSERVED_QUEUE } from "../events/outcome-observed.js";
import { TRANSACTION_CREATED_QUEUE } from "../events/transaction-created.js";

/** Application name reported by the count connection. */
export const QUEUE_ADMIN_APPLICATION_NAME = "spendlab-ledger-queue-admin";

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

/** Purge seam: empty both ingestion queues and report how many events they held. */
export interface QueuePurger {
  purge(): Promise<PurgedQueues>;
  close(): Promise<void>;
}

export interface PgBossQueuePurgerOptions {
  /** `QUEUE_DATABASE_URL`; `undefined` means the queue is unconfigured. */
  queueDatabaseUrl: string | undefined;
  /** Optional logger for background pg-boss errors. */
  logger?: PublisherLogger;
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
 * One short-lived connection per purge: reset is a rare operator action, so a
 * pool that lives for the process lifetime would be idle capacity.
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
 * Supervision, schedules, and the instance registry are off exactly as in the
 * publisher: this client never works a job, it only migrates the schema (on
 * `start`) and truncates the ingestion queue.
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
 * Unlike the publisher this one *does* reject: a purge that could not connect,
 * count, or delete must fail the reset rather than silently leave old events
 * behind for the consumer to pick up.
 */
export function createPgBossQueuePurger(options: PgBossQueuePurgerOptions): QueuePurger {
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
      // Idempotent in pg-boss. It also guarantees both queues exist, because
      // `deleteAllJobs` throws for an unknown queue.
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
      await current.client.stop({ graceful: false, timeout: 1_000 }).catch((error: unknown) => {
        logger?.error({ err: describeError(error) }, "queue admin client could not be stopped");
      });
    },
  };
}
