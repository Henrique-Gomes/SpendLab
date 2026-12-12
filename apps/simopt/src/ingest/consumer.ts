/**
 * pg-boss consumer for the `transaction-created` and `outcome-observed` queues.
 *
 * The consumer reads the `transaction-created` queue from `db-queue`, validates
 * each payload, re-orders the micro-batch by occurrence time, and applies it to
 * the analytics store. In the same poll it then reads the `outcome-observed`
 * queue and appends the observations to the ClickHouse replica, advancing an
 * **independent** outcome watermark (`outcome_ingest_state`). The two streams
 * share one loop and one connection but never share state: a stalled outcome
 * event shows as outcome lag and leaves the transaction watermark untouched.
 *
 * Ingestion is fire-and-forget (no outbox, retry, DLQ, or backoff), so the
 * consumer's job is to be *idempotent and loss tolerant*, not to guarantee
 * delivery:
 *
 * - **Micro-batches.** Each poll fetches at most `batchSize` jobs. pg-boss
 *   delivers in queue order, which is not occurrence order, so the batch is
 *   sorted by `occurredAt` and then by transaction id *before* it is applied.
 *   The comparator is the reference pipeline's
 *   (`@spendlab/domain/features`), so the upserts happen in the same sequence a
 *   single ordered pass would produce. The history-dependent features no longer
 *   depend on this order at all: the feature pipeline recomputes them from the
 *   persisted rows in the reference order inside the same batch transaction.
 * - **Drop, never crash.** An unknown `schemaVersion` or an invalid payload is
 *   logged and its job is completed without a write. The rest of the batch is
 *   processed normally, and the watermark does not advance for a dropped event:
 *   a dropped event is a permanent gap, which is exactly what makes lag visible.
 * - **One ordered batch per apply.** The rows are appended and the watermark is
 *   written last; ClickHouse has no transaction, so a failure mid-batch can leave
 *   the rows an append already wrote while the watermark stays behind — which is
 *   exactly the visible lag the pipeline reports. The jobs are failed (no retry,
 *   `retryLimit: 0`) and the poll loop logs and continues.
 *
 * Lifecycle: `start()` connects and runs the poll loop, `stop()` stops the loop
 * and closes the queue client. Both are idempotent, and both are no-ops when a
 * store URL is missing — a service without `QUEUE_DATABASE_URL` or
 * `CLICKHOUSE_URL` boots, reports the store down in `/health`, and never starts
 * a worker. `pollOnce()` processes exactly one micro-batch and is the
 * deterministic seam for tests (and for `POST /admin/drain` later).
 */

import { compareByOccurrence } from "@spendlab/domain/features";
import { PgBoss, type ConstructorOptions, type Queue, type StopOptions } from "pg-boss";
import { parseTransactionCreatedEvent, TRANSACTION_CREATED_QUEUE, type IngestedEvent } from "./event.js";
import { buildFeatureRow } from "./feature-row.js";
import {
  OUTCOME_OBSERVED_QUEUE,
  parseOutcomeObservedEvent,
  type IngestedOutcomeEvent,
} from "./outcome-event.js";
import type { OutcomeStore } from "./outcome-store.js";
import type { FeatureStore, IngestProgress } from "./store.js";

/** Jobs per ordered micro-batch. */
export const DEFAULT_MICRO_BATCH_SIZE = 100;

/** Idle wait before the next fetch when the queue came back empty. */
export const DEFAULT_POLL_INTERVAL_MS = 1_000;

/** Schema pg-boss owns inside `db-queue`. */
export const QUEUE_SCHEMA = "pgboss";

/** Application name reported by the consumer's connections. */
export const QUEUE_APPLICATION_NAME = "spendlab-simopt-consumer";

/**
 * Queue settings, mirrored from the ledger's publisher so a consumer that boots
 * first creates the queue with the same no-retry contract. `deadLetter` is
 * deliberately absent: a failed job is terminal.
 */
export const TRANSACTION_QUEUE_OPTIONS: Omit<Queue, "name"> = {
  retryLimit: 0,
  retryDelay: 0,
  retryBackoff: false,
};

/** Bounds how long an unreachable queue can hold the start of the consumer. */
export const QUEUE_CONNECTION_TIMEOUT_MS = 5_000;

/** Bounds a hung queue statement (fetch, complete, fail). */
export const QUEUE_STATEMENT_TIMEOUT_MS = 15_000;

/** How long `stop()` waits for pg-boss to close its pool. */
export const QUEUE_STOP_TIMEOUT_MS = 5_000;

/** Minimal logger seam; `app.log` satisfies it. */
export interface ConsumerLogger {
  info(context: Record<string, unknown>, message: string): void;
  warn(context: Record<string, unknown>, message: string): void;
  error(context: Record<string, unknown>, message: string): void;
}

/** The slice of a fetched pg-boss job the consumer reads. */
export interface FetchedJob {
  id: string;
  /** The stored `TransactionCreated` envelope, validated before use. */
  data: unknown;
}

/**
 * The slice of pg-boss the consumer uses. Narrowing it keeps the lifecycle
 * testable without a database.
 */
export interface QueueConsumerClient {
  start(): Promise<unknown>;
  createQueue(name: string, options?: Omit<Queue, "name">): Promise<void>;
  fetch(name: string, options?: { batchSize?: number }): Promise<FetchedJob[]>;
  complete(name: string, ids: string[]): Promise<unknown>;
  fail(name: string, ids: string[], data?: unknown): Promise<unknown>;
  stop(options?: StopOptions): Promise<void>;
  on(event: "error", handler: (error: unknown) => void): unknown;
}

export interface IngestionConsumerOptions {
  /** `QUEUE_DATABASE_URL`; `undefined` disables the consumer. */
  queueDatabaseUrl: string | undefined;
  /** Analytics sink. `configured: false` also disables the consumer. */
  store: FeatureStore;
  /**
   * Outcome replica sink. When present, every poll also drains
   * `outcome-observed`; when absent, the consumer is transaction-only (the unit
   * tests' narrow double).
   */
  outcomeStore?: OutcomeStore;
  logger?: ConsumerLogger;
  /** Jobs per micro-batch; defaults to `DEFAULT_MICRO_BATCH_SIZE`. */
  batchSize?: number;
  /** Idle poll interval; defaults to `DEFAULT_POLL_INTERVAL_MS`. */
  pollIntervalMs?: number;
  /** Feature version stamped on the rows; defaults to the pipeline's version. */
  featureVersion?: string;
  /** Test seam: replace the pg-boss client factory. */
  createClient?: (connectionString: string) => QueueConsumerClient;
}

/** What one poll did. */
export interface BatchOutcome {
  /** `transaction-created` jobs fetched from the queue. */
  received: number;
  /** Transaction events applied to the analytics store. */
  processed: number;
  /** Transaction events dropped as unknown-version or invalid. */
  dropped: number;
  /** `outcome-observed` jobs fetched in the same poll. */
  outcomeReceived: number;
  /** Outcome events applied to the replica. */
  outcomeProcessed: number;
  /** Outcome events dropped as unknown-version or invalid. */
  outcomeDropped: number;
}

/** Result of `start()`. The consumer never throws on a missing or dead queue. */
export type ConsumerStartResult =
  | { started: true }
  | { started: false; reason: "disabled" | "failed"; detail: string };

/** Lifecycle state. `running` means the poll loop is active. */
export type IngestionConsumerState = "stopped" | "running";

/** The lifecycle the server wires to `listen` and `close`. */
export interface IngestionConsumer {
  readonly state: IngestionConsumerState;
  start(): Promise<ConsumerStartResult>;
  stop(): Promise<void>;
  /**
   * Fetch and apply exactly one ordered micro-batch.
   *
   * `batchSize` overrides the consumer's configured size for this poll only.
   * `POST /admin/drain` uses it to load a 30k-event backlog in a handful of
   * recomputes instead of hundreds (see `src/admin/drain.ts`); steady-state
   * consumption keeps `DEFAULT_MICRO_BATCH_SIZE`.
   */
  pollOnce(batchSize?: number): Promise<BatchOutcome>;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Production client: a worker-only pg-boss instance on `db-queue`.
 *
 * Instance registration and schedules are off (nothing to register and nothing
 * to schedule); supervision stays on because it owns queue maintenance —
 * expiring jobs of a crashed consumer, pruning archived jobs, keeping the queue
 * statistics the integration test reads.
 */
function createPgBossConsumerClient(connectionString: string): QueueConsumerClient {
  const options: ConstructorOptions = {
    connectionString,
    schema: QUEUE_SCHEMA,
    application_name: QUEUE_APPLICATION_NAME,
    max: 3,
    connectionTimeoutMillis: QUEUE_CONNECTION_TIMEOUT_MS,
    options: `-c statement_timeout=${QUEUE_STATEMENT_TIMEOUT_MS}`,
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
    fetch: async (name, fetchOptions) => boss.fetch(name, fetchOptions),
    complete: async (name, ids) => boss.complete(name, ids),
    fail: async (name, ids, data) => boss.fail(name, ids, data),
    stop: async (stopOptions) => {
      await boss.stop(stopOptions);
    },
    on: (event, handler) => boss.on(event, handler),
  };
}

/**
 * Order a micro-batch by occurrence time, then by transaction id.
 *
 * This is the reference pipeline's comparator (`@spendlab/domain/features`), so
 * the upserts of one batch happen in the sequence the deterministic seed
 * produced, whatever order the queue delivered. The history-dependent features
 * are later recomputed from the persisted rows in the same order, so the batch
 * order only decides which upsert wins when the same transaction is delivered
 * twice inside one batch.
 */
export function orderByOccurrence(events: readonly IngestedEvent[]): IngestedEvent[] {
  return [...events].sort((left, right) =>
    compareByOccurrence(
      { transactionId: left.transaction.id, occurredAt: left.transaction.occurredAt },
      { transactionId: right.transaction.id, occurredAt: right.transaction.occurredAt },
    ),
  );
}

/** Create the queue consumer. Nothing connects until `start()` or `pollOnce()`. */
export function createIngestionConsumer(options: IngestionConsumerOptions): IngestionConsumer {
  const { queueDatabaseUrl, store, outcomeStore, logger } = options;
  const batchSize = options.batchSize ?? DEFAULT_MICRO_BATCH_SIZE;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const createClient = options.createClient ?? createPgBossConsumerClient;

  let client: QueueConsumerClient | undefined;
  let running = false;
  let loop: Promise<void> | undefined;
  let idleTimer: NodeJS.Timeout | undefined;
  let idleResolve: (() => void) | undefined;

  async function stopQuietly(connection: QueueConsumerClient): Promise<void> {
    await connection.stop({ graceful: false, timeout: QUEUE_STOP_TIMEOUT_MS }).catch((error: unknown) => {
      logger?.error({ err: describeError(error) }, "queue client could not be stopped");
    });
  }

  /** Connect once; a failed start leaves nothing cached so the next poll retries. */
  async function connect(): Promise<QueueConsumerClient> {
    if (client !== undefined) {
      return client;
    }
    if (queueDatabaseUrl === undefined || queueDatabaseUrl.length === 0) {
      throw new Error("QUEUE_DATABASE_URL is not set");
    }

    const created = createClient(queueDatabaseUrl);
    created.on("error", (error: unknown) => {
      logger?.error({ err: describeError(error) }, "queue client reported an error");
    });

    try {
      await created.start();
      // Idempotent in pg-boss; it never rewrites a queue the ledger already made.
      await created.createQueue(TRANSACTION_CREATED_QUEUE, TRANSACTION_QUEUE_OPTIONS);
      if (outcomeStore !== undefined) {
        await created.createQueue(OUTCOME_OBSERVED_QUEUE, TRANSACTION_QUEUE_OPTIONS);
      }
    } catch (error) {
      await stopQuietly(created);
      throw error;
    }

    client = created;
    return created;
  }

  /**
   * The newest publication time in the batch wins the watermark.
   *
   * The ledger stamps one `publishedAt` per request, so a whole batch usually
   * ties; the last event in occurrence order then names the watermark, which
   * keeps `lastEventId` and `lastProcessedEventAt` describing the same event.
   */
  function progressFor(
    events: readonly { eventId: string; publishedAt: Date }[],
  ): IngestProgress {
    let last = events[0]!;
    for (const event of events) {
      if (event.publishedAt.getTime() >= last.publishedAt.getTime()) {
        last = event;
      }
    }
    return {
      processedCount: events.length,
      lastProcessedEventAt: last.publishedAt,
      lastEventId: last.eventId,
    };
  }

  /**
   * Fetch, validate, and apply one micro-batch of transaction events.
   *
   * Returns the counters only; the jobs of this queue are completed or failed
   * here, independently of the outcome queue.
   */
  async function pollTransactionBatch(
    connection: QueueConsumerClient,
    batchSizeOverride?: number,
  ): Promise<{ received: number; processed: number; dropped: number }> {
    const jobs = await connection.fetch(TRANSACTION_CREATED_QUEUE, {
      batchSize: batchSizeOverride ?? batchSize,
    });
    if (jobs.length === 0) {
      return { received: 0, processed: 0, dropped: 0 };
    }

    const events: IngestedEvent[] = [];
    let dropped = 0;
    for (const job of jobs) {
      const parsed = parseTransactionCreatedEvent(job.data);
      if (parsed.ok) {
        events.push(parsed.event);
        continue;
      }
      dropped += 1;
      logger?.warn(
        { jobId: job.id, code: parsed.code, field: parsed.field, reason: parsed.message },
        "dropping ingestion event",
      );
    }

    if (events.length > 0) {
      const ordered = orderByOccurrence(events);
      const rows = ordered.map((event) =>
        buildFeatureRow(event, { featureVersion: options.featureVersion }),
      );
      try {
        await store.applyBatch(rows, progressFor(ordered));
      } catch (error) {
        // The batch is lost: retryLimit is 0 by contract, so fail the jobs and
        // let the loop keep going instead of blocking the queue behind them.
        await connection
          .fail(TRANSACTION_CREATED_QUEUE, jobs.map((job) => job.id), {
            message: describeError(error),
          })
          .catch((failError: unknown) => {
            logger?.error(
              { err: describeError(failError) },
              "failed ingestion jobs could not be marked as failed",
            );
          });
        throw error;
      }
    }

    await connection.complete(TRANSACTION_CREATED_QUEUE, jobs.map((job) => job.id));
    return { received: jobs.length, processed: events.length, dropped };
  }

  /**
   * Fetch, validate, and apply one micro-batch of outcome events.
   *
   * Outcomes are appended in delivery order: they are independent observations,
   * not a sequence, so no occurrence ordering is needed. A duplicate delivery is
   * applied again and collapses by outcome id; a dropped event leaves the
   * outcome watermark behind (visible lag) and is never retried.
   */
  async function pollOutcomeBatch(
    connection: QueueConsumerClient,
    batchSizeOverride?: number,
  ): Promise<{ received: number; processed: number; dropped: number }> {
    if (outcomeStore === undefined) {
      return { received: 0, processed: 0, dropped: 0 };
    }
    const jobs = await connection.fetch(OUTCOME_OBSERVED_QUEUE, {
      batchSize: batchSizeOverride ?? batchSize,
    });
    if (jobs.length === 0) {
      return { received: 0, processed: 0, dropped: 0 };
    }

    const events: IngestedOutcomeEvent[] = [];
    let dropped = 0;
    for (const job of jobs) {
      const parsed = parseOutcomeObservedEvent(job.data);
      if (parsed.ok) {
        events.push(parsed.event);
        continue;
      }
      dropped += 1;
      logger?.warn(
        { jobId: job.id, code: parsed.code, field: parsed.field, reason: parsed.message },
        "dropping outcome event",
      );
    }

    if (events.length > 0) {
      try {
        await outcomeStore.applyOutcomes(
          events.map((event) => event.outcome),
          progressFor(events),
        );
      } catch (error) {
        await connection
          .fail(OUTCOME_OBSERVED_QUEUE, jobs.map((job) => job.id), {
            message: describeError(error),
          })
          .catch((failError: unknown) => {
            logger?.error(
              { err: describeError(failError) },
              "failed outcome jobs could not be marked as failed",
            );
          });
        throw error;
      }
    }

    await connection.complete(OUTCOME_OBSERVED_QUEUE, jobs.map((job) => job.id));
    return { received: jobs.length, processed: events.length, dropped };
  }

  async function pollOnce(batchSizeOverride?: number): Promise<BatchOutcome> {
    const connection = await connect();

    // Transactions first: an outcome can arrive before its feature row, but
    // applying the transaction batch first keeps a single poll's writes in the
    // order the streams were produced when both are present.
    const transactions = await pollTransactionBatch(connection, batchSizeOverride);
    const outcomes = await pollOutcomeBatch(connection, batchSizeOverride);

    return {
      received: transactions.received,
      processed: transactions.processed,
      dropped: transactions.dropped,
      outcomeReceived: outcomes.received,
      outcomeProcessed: outcomes.processed,
      outcomeDropped: outcomes.dropped,
    };
  }

  function idle(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      idleResolve = resolve;
      idleTimer = setTimeout(() => {
        idleTimer = undefined;
        idleResolve = undefined;
        resolve();
      }, ms);
      idleTimer.unref();
    });
  }

  /** Cut an idle wait short so `stop()` does not wait out the poll interval. */
  function wake(): void {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    const resolve = idleResolve;
    idleResolve = undefined;
    resolve?.();
  }

  async function run(): Promise<void> {
    while (running) {
      try {
        const outcome = await pollOnce();
        // `running` is re-checked after the await: `stop()` may have landed while
        // the fetch was in flight, and a fresh idle wait would delay it. The loop
        // idles only when both queues came back empty.
        if (outcome.received === 0 && outcome.outcomeReceived === 0 && running) {
          await idle(pollIntervalMs);
        }
      } catch (error) {
        // Ingestion loss is accepted and must never stop the loop; the failed
        // jobs stay visible in the queue and as lag in the watermark.
        logger?.error({ err: describeError(error) }, "ingestion batch failed");
        if (running) {
          await idle(pollIntervalMs);
        }
      }
    }
  }

  async function start(): Promise<ConsumerStartResult> {
    if (running) {
      return { started: true };
    }
    if (queueDatabaseUrl === undefined || queueDatabaseUrl.length === 0) {
      const detail = "QUEUE_DATABASE_URL is not set";
      logger?.warn({ envVar: "QUEUE_DATABASE_URL" }, `ingestion consumer disabled: ${detail}`);
      return { started: false, reason: "disabled", detail };
    }
    if (!store.configured) {
      const detail = `${store.envVar} is not set`;
      logger?.warn({ envVar: store.envVar }, `ingestion consumer disabled: ${detail}`);
      return { started: false, reason: "disabled", detail };
    }
    if (outcomeStore !== undefined && !outcomeStore.configured) {
      const detail = `${outcomeStore.envVar} is not set`;
      logger?.warn(
        { envVar: outcomeStore.envVar },
        `outcome consumer disabled: ${detail}`,
      );
      return { started: false, reason: "disabled", detail };
    }

    try {
      await connect();
    } catch (error) {
      const detail = describeError(error);
      logger?.error({ err: detail }, "ingestion consumer could not start");
      return { started: false, reason: "failed", detail };
    }

    running = true;
    loop = run();
    logger?.info(
      {
        queue: TRANSACTION_CREATED_QUEUE,
        outcomeQueue: outcomeStore === undefined ? null : OUTCOME_OBSERVED_QUEUE,
        batchSize,
        pollIntervalMs,
      },
      "ingestion consumer started",
    );
    return { started: true };
  }

  async function stop(): Promise<void> {
    running = false;
    wake();

    const activeLoop = loop;
    loop = undefined;
    if (activeLoop !== undefined) {
      await activeLoop;
    }

    const activeClient = client;
    client = undefined;
    if (activeClient !== undefined) {
      await stopQuietly(activeClient);
    }
  }

  return {
    get state(): IngestionConsumerState {
      return running ? "running" : "stopped";
    },
    start,
    stop,
    pollOnce,
  };
}
