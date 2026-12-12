/**
 * Fire-and-forget `TransactionCreated` publisher.
 *
 * The ledger commits a batch through `IngestService`, then hands the committed
 * rows to this publisher. Each row becomes exactly one pg-boss job in the
 * dedicated `db-queue` Postgres (`QUEUE_DATABASE_URL`), on the single
 * `transaction-created` queue.
 *
 * Deliberate non-features, per the ingestion spec:
 * - no outbox and no relay: the queue is written after the ledger commits, so a
 *   failed publish simply loses that event;
 * - `retryLimit: 0`, no dead-letter queue, no backoff: pg-boss never redelivers
 *   an event. The retry limit is set on the queue *and* on every job, because
 *   `createQueue` does not rewrite the options of a queue that already exists;
 * - no blocking on consumers: this module only enqueues.
 *
 * A publish failure never throws to the caller. The publisher reports it as a
 * count plus messages, and the ingest service logs and ignores it, so the
 * committed transaction still gets its 201 response.
 *
 * The pg-boss instance is created and migrated lazily on the first publish, so
 * the ledger boots (and answers `/health` and `503 STORE_UNAVAILABLE` for its
 * own store) without a reachable queue. A failed start is not cached: the next
 * publish opens a fresh connection. That is connection recovery on a later
 * request, not a retry of a lost event.
 */

import { randomUUID } from "node:crypto";
import {
  PgBoss,
  type ConstructorOptions,
  type JobInsert,
  type Queue,
  type StopOptions,
} from "pg-boss";
import type { TransactionOutcomeRecord } from "../outcomes/contract.js";
import type { IngestTransaction } from "../transactions/contract.js";
import {
  buildOutcomeObservedEvent,
  OUTCOME_OBSERVED_QUEUE,
  type OutcomeObservedEventV1,
} from "./outcome-observed.js";
import {
  buildTransactionCreatedEvent,
  TRANSACTION_CREATED_QUEUE,
  type TransactionCreatedEventV1,
} from "./transaction-created.js";

/** Schema pg-boss owns inside `db-queue`. */
export const QUEUE_SCHEMA = "pgboss";

/** Application name reported by the publisher's connections. */
export const QUEUE_APPLICATION_NAME = "spendlab-ledger-publisher";

/**
 * Queue settings. `deadLetter` is intentionally absent: a failed or expired job
 * is terminal, never copied to another queue.
 */
export const TRANSACTION_QUEUE_OPTIONS: Omit<Queue, "name"> = {
  retryLimit: 0,
  retryDelay: 0,
  retryBackoff: false,
};

/** Events per `insert` round trip. A chunk that fails loses only its own rows. */
export const PUBLISH_CHUNK_SIZE = 100;

/** Bounds how long an unreachable queue can delay a committed request. */
export const QUEUE_CONNECTION_TIMEOUT_MS = 5_000;

/** Bounds a hung migration or insert on the queue connection. */
export const QUEUE_STATEMENT_TIMEOUT_MS = 10_000;

/** Minimal logger seam; `app.log` satisfies it. */
export interface PublisherLogger {
  /** Mirrors the Fastify logger signature so `app.log` can be passed in. */
  error(context: Record<string, unknown>, message: string): void;
}

/** Outcome of one `publish` call. Never thrown: the service reads the counts. */
export interface PublishResult {
  /** Events the queue accepted. */
  enqueued: number;
  /** Events the queue did not accept. Accepted loss; never retried. */
  failed: number;
  /** One message per failed chunk, for logging. */
  errors: string[];
}

/**
 * The seam the ingest service depends on: publish the already-committed rows,
 * one event each, and report what happened. Implementations must not throw.
 */
export interface TransactionPublisher {
  publish(transactions: readonly IngestTransaction[]): Promise<PublishResult>;
  close(): Promise<void>;
}

/**
 * The seam the outcome service depends on: publish the already-committed
 * observations, one event each, and report what happened. As with transactions,
 * implementations must not throw; the source append is already durable.
 */
export interface OutcomePublisher {
  publishOutcomes(outcomes: readonly TransactionOutcomeRecord[]): Promise<PublishResult>;
}

/**
 * The slice of pg-boss the publisher uses. Narrowing it keeps the wiring
 * testable without a database and leaves room for a language-neutral queue
 * later.
 */
export interface QueueClient {
  start(): Promise<unknown>;
  createQueue(name: string, options?: Omit<Queue, "name">): Promise<void>;
  insert(name: string, jobs: JobInsert[], options?: { returnId?: boolean }): Promise<string[] | null>;
  stop(options?: StopOptions): Promise<void>;
  on(event: "error", handler: (error: unknown) => void): unknown;
}

export interface PgBossPublisherOptions {
  /** `QUEUE_DATABASE_URL`; `undefined` means the queue is unconfigured. */
  queueDatabaseUrl: string | undefined;
  /** Optional logger for background pg-boss errors. */
  logger?: PublisherLogger;
  /** Test seams: deterministic event ids and publish time. */
  newEventId?: () => string;
  now?: () => Date;
  /** Test seam: replace the pg-boss client factory. */
  createClient?: (connectionString: string) => QueueClient;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

/**
 * Production client: a producer-only pg-boss instance. Supervision, schedules,
 * and the instance registry are off because the publisher never works jobs.
 *
 * Connect and statement timeouts matter here: publishing runs after the commit
 * and the request waits for it, so an unreachable or black-holed `db-queue` must
 * fail in seconds instead of holding the 201 response open.
 */
function createPgBossClient(connectionString: string): QueueClient {
  const options: ConstructorOptions = {
    connectionString,
    schema: QUEUE_SCHEMA,
    application_name: QUEUE_APPLICATION_NAME,
    max: 2,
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
    insert: async (name, jobs, insertOptions) => boss.insert(name, jobs, insertOptions),
    stop: async (stopOptions) => {
      await boss.stop(stopOptions);
    },
    on: (event, handler) => boss.on(event, handler),
  };
}

interface Connection {
  client: QueueClient;
  ready: Promise<QueueClient>;
}

/**
 * Create the pg-boss publisher.
 *
 * `publish` never rejects: a missing URL, an unreachable `db-queue`, or a
 * rejected insert all come back as `failed` events with an explanatory error.
 */
export function createPgBossPublisher(
  options: PgBossPublisherOptions,
): TransactionPublisher & OutcomePublisher {
  const { queueDatabaseUrl, logger } = options;
  const createClient = options.createClient ?? createPgBossClient;
  const newEventId = options.newEventId ?? randomUUID;
  const now = options.now ?? (() => new Date());

  let connection: Connection | undefined;

  function closeQuietly(client: QueueClient, stopOptions: StopOptions): Promise<void> {
    return client.stop(stopOptions).catch((error: unknown) => {
      logger?.error({ err: describeError(error) }, "queue client could not be stopped");
    });
  }

  function connect(): Promise<QueueClient> {
    if (connection !== undefined) {
      return connection.ready;
    }

    if (queueDatabaseUrl === undefined || queueDatabaseUrl.length === 0) {
      return Promise.reject(new Error("QUEUE_DATABASE_URL is not set"));
    }

    const client = createClient(queueDatabaseUrl);
    client.on("error", (error: unknown) => {
      logger?.error({ err: describeError(error) }, "queue client reported an error");
    });

    const ready = (async () => {
      await client.start();
      // Idempotent in pg-boss (insert-on-conflict): it never rewrites the
      // options of a queue another service already created. Both ingestion
      // queues exist as soon as either publisher connects, so a reset can purge
      // them and the phase-2 consumer always finds its queue.
      await client.createQueue(TRANSACTION_CREATED_QUEUE, TRANSACTION_QUEUE_OPTIONS);
      await client.createQueue(OUTCOME_OBSERVED_QUEUE, TRANSACTION_QUEUE_OPTIONS);
      return client;
    })();

    const current: Connection = { client, ready };
    ready.catch(() => {
      // Do not cache a failed start: drop the half-open client so the next
      // publish reconnects instead of failing forever.
      if (connection === current) {
        connection = undefined;
      }
      void closeQuietly(client, { graceful: false });
    });
    connection = current;

    return ready;
  }

  return {
    async publish(transactions: readonly IngestTransaction[]): Promise<PublishResult> {
      const result: PublishResult = { enqueued: 0, failed: 0, errors: [] };
      if (transactions.length === 0) {
        return result;
      }

      // One publish time per call: every event enqueued by this request carries
      // the same `publishedAt`, and each event gets its own `eventId`.
      const publishedAt = now();
      let client: QueueClient;
      try {
        client = await connect();
      } catch (error) {
        result.failed = transactions.length;
        result.errors.push(describeError(error));
        return result;
      }

      for (const chunk of chunks(transactions, PUBLISH_CHUNK_SIZE)) {
        const jobs: JobInsert<TransactionCreatedEventV1>[] = chunk.map((transaction) => ({
          // Per-job retry limit as well: the queue may predate this publisher.
          retryLimit: 0,
          data: buildTransactionCreatedEvent(transaction, {
            eventId: newEventId(),
            publishedAt,
          }),
        }));

        try {
          const ids = await client.insert(TRANSACTION_CREATED_QUEUE, jobs, { returnId: true });
          result.enqueued += ids === null ? chunk.length : ids.length;
        } catch (error) {
          result.failed += chunk.length;
          result.errors.push(describeError(error));
        }
      }

      return result;
    },

    async publishOutcomes(outcomes: readonly TransactionOutcomeRecord[]): Promise<PublishResult> {
      const result: PublishResult = { enqueued: 0, failed: 0, errors: [] };
      if (outcomes.length === 0) {
        return result;
      }

      const publishedAt = now();
      let client: QueueClient;
      try {
        client = await connect();
      } catch (error) {
        result.failed = outcomes.length;
        result.errors.push(describeError(error));
        return result;
      }

      for (const chunk of chunks(outcomes, PUBLISH_CHUNK_SIZE)) {
        const jobs: JobInsert<OutcomeObservedEventV1>[] = chunk.map((outcome) => ({
          retryLimit: 0,
          data: buildOutcomeObservedEvent(outcome, {
            eventId: newEventId(),
            publishedAt,
          }),
        }));

        try {
          const ids = await client.insert(OUTCOME_OBSERVED_QUEUE, jobs, { returnId: true });
          result.enqueued += ids === null ? chunk.length : ids.length;
        } catch (error) {
          result.failed += chunk.length;
          result.errors.push(describeError(error));
        }
      }

      return result;
    },

    async close(): Promise<void> {
      const current = connection;
      connection = undefined;
      if (current === undefined) {
        return;
      }
      await current.client.stop({ graceful: false, timeout: 1_000 }).catch((error: unknown) => {
        logger?.error({ err: describeError(error) }, "queue client could not be stopped");
      });
    },
  };
}
