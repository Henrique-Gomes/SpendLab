/**
 * Consumer lifecycle and micro-batch contract, with the queue and the analytics
 * store replaced by test doubles.
 *
 * Two things are asserted here that the Postgres integration suite cannot see as
 * cheaply: that a consumer without a queue URL never starts a worker, and the
 * exact ordered micro-batch handed to the store (including which jobs are
 * completed, failed, or dropped).
 */

import { describe, expect, it } from "vitest";
import {
  createIngestionConsumer,
  orderByOccurrence,
  type ConsumerLogger,
  type FetchedJob,
  type IngestionConsumerOptions,
  type QueueConsumerClient,
} from "./consumer.js";
import { TRANSACTION_CREATED_QUEUE, type IngestedEvent } from "./event.js";
import type { FeatureRowInput } from "./feature-row.js";
import { OUTCOME_OBSERVED_QUEUE, type OutcomeRowInput } from "./outcome-event.js";
import type { OutcomeStore } from "./outcome-store.js";
import type { FeatureStore, IngestProgress } from "./store.js";

/** One stored `TransactionCreated` v1 envelope. */
function envelope(
  transactionId: string,
  occurredAt: string,
  options: { publishedAt?: string } = {},
): Record<string, unknown> {
  return {
    eventType: "TransactionCreated",
    schemaVersion: 1,
    eventId: `event-${transactionId}`,
    publishedAt: options.publishedAt ?? "2025-01-15T12:00:00.000Z",
    transaction: {
      id: transactionId,
      occurredAt,
      amountCents: 4_200,
      currency: "USD",
      description: "Team lunch",
      isStory: false,
      employee: {
        id: "emp_001",
        name: "Avery Chen",
        departmentId: "dep_eng",
        departmentName: "Engineering",
        seniority: "IC",
        country: "US",
      },
      merchant: {
        id: "mer_001",
        name: "Northwind meals 001",
        category: "meals",
        country: "US",
        approvedVendor: false,
      },
      riskScore: null,
      riskEngineVersion: null,
      riskScoreAsOf: null,
    },
  };
}

interface FakeQueue {
  client: QueueConsumerClient;
  /** Jobs still waiting to be fetched, one list per queue. */
  pending: Record<string, FetchedJob[]>;
  completed: string[][];
  failed: string[][];
  outcomeCompleted: string[][];
  outcomeFailed: string[][];
  starts: number;
  stops: number;
  fetches: number;
  queuesCreated: string[];
}

/**
 * A pg-boss double that hands out each queue's jobs in arrival order.
 *
 * The two queues are kept apart on purpose: the consumer's contract is that a
 * transaction batch and an outcome batch are applied, completed, and failed
 * independently.
 */
function fakeQueue(jobs: FetchedJob[] = [], outcomeJobs: FetchedJob[] = []): FakeQueue {
  const queue: FakeQueue = {
    pending: {
      [TRANSACTION_CREATED_QUEUE]: [...jobs],
      [OUTCOME_OBSERVED_QUEUE]: [...outcomeJobs],
    },
    completed: [],
    failed: [],
    outcomeCompleted: [],
    outcomeFailed: [],
    starts: 0,
    stops: 0,
    fetches: 0,
    queuesCreated: [],
    client: {
      async start() {
        queue.starts += 1;
      },
      async createQueue(name) {
        queue.queuesCreated.push(name);
      },
      async fetch(name, options) {
        queue.fetches += 1;
        const pending = queue.pending[name] ?? [];
        return pending.splice(0, options?.batchSize ?? 1);
      },
      async complete(name, ids) {
        const target = name === OUTCOME_OBSERVED_QUEUE ? queue.outcomeCompleted : queue.completed;
        target.push([...ids]);
      },
      async fail(name, ids) {
        const target = name === OUTCOME_OBSERVED_QUEUE ? queue.outcomeFailed : queue.failed;
        target.push([...ids]);
      },
      async stop() {
        queue.stops += 1;
      },
      on() {
        return undefined;
      },
    },
  };
  return queue;
}

function job(id: string, data: unknown): FetchedJob {
  return { id, data };
}

interface RecordedBatch {
  rows: FeatureRowInput[];
  progress: IngestProgress;
}

interface RecordingStore extends FeatureStore {
  batches: RecordedBatch[];
}

function recordingStore(options: { configured?: boolean; failTimes?: number } = {}): RecordingStore {
  let failuresLeft = options.failTimes ?? 0;
  const store: RecordingStore = {
    configured: options.configured ?? true,
    envVar: "CLICKHOUSE_URL",
    batches: [],
    async applyBatch(rows, progress) {
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        throw new Error("analytics store unavailable");
      }
      store.batches.push({ rows: [...rows], progress });
    },
    async close() {},
  };
  return store;
}

/** One stored `OutcomeObserved` v1 envelope. */
function outcomeEnvelope(
  outcomeId: string,
  transactionId: string,
  options: { publishedAt?: string; schemaVersion?: number; outcome?: unknown } = {},
): Record<string, unknown> {
  return {
    eventType: "OutcomeObserved",
    schemaVersion: options.schemaVersion ?? 1,
    eventId: `event-${outcomeId}`,
    publishedAt: options.publishedAt ?? "2025-01-15T12:00:00.000Z",
    outcome: {
      id: outcomeId,
      transactionId,
      source: "chargeback",
      outcome: options.outcome ?? "bad",
      riskType: "velocity",
      observedAt: "2025-04-14T10:32:00.000Z",
      amountCents: 4_200,
    },
  };
}

interface RecordedOutcomeBatch {
  rows: OutcomeRowInput[];
  progress: IngestProgress;
}

interface RecordingOutcomeStore extends OutcomeStore {
  batches: RecordedOutcomeBatch[];
}

/** The outcome sink: records each applied batch, can fail on demand. */
function recordingOutcomeStore(
  options: { configured?: boolean; failTimes?: number } = {},
): RecordingOutcomeStore {
  let failuresLeft = options.failTimes ?? 0;
  const store: RecordingOutcomeStore = {
    configured: options.configured ?? true,
    envVar: "CLICKHOUSE_URL",
    batches: [],
    async applyOutcomes(rows, progress) {
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        throw new Error("outcome replica unavailable");
      }
      store.batches.push({ rows: [...rows], progress });
    },
    async close() {},
  };
  return store;
}

function silentLogger(): ConsumerLogger & { entries: { level: string; message: string }[] } {
  const entries: { level: string; message: string }[] = [];
  return {
    entries,
    info(_context, message) {
      entries.push({ level: "info", message });
    },
    warn(_context, message) {
      entries.push({ level: "warn", message });
    },
    error(_context, message) {
      entries.push({ level: "error", message });
    },
  };
}

function consumer(
  queue: FakeQueue | undefined,
  store: FeatureStore,
  overrides: Partial<IngestionConsumerOptions> = {},
) {
  return createIngestionConsumer({
    queueDatabaseUrl: queue === undefined ? undefined : "postgresql://queue/verify",
    store,
    pollIntervalMs: 5,
    createClient: () => {
      if (queue === undefined) throw new Error("no queue");
      return queue.client;
    },
    ...overrides,
  });
}

/** Poll a predicate until it holds; the consumer loop is asynchronous. */
async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the consumer");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("createIngestionConsumer: lifecycle", () => {
  it("does not start a worker when QUEUE_DATABASE_URL is missing", async () => {
    const store = recordingStore();
    const logger = silentLogger();
    const ingestion = consumer(undefined, store, { logger });

    const result = await ingestion.start();

    expect(result).toEqual({
      started: false,
      reason: "disabled",
      detail: "QUEUE_DATABASE_URL is not set",
    });
    expect(ingestion.state).toBe("stopped");
    expect(store.batches).toHaveLength(0);
    expect(logger.entries).toContainEqual({
      level: "warn",
      message: "ingestion consumer disabled: QUEUE_DATABASE_URL is not set",
    });

    // Stopping something that never started is a no-op.
    await expect(ingestion.stop()).resolves.toBeUndefined();
  });

  it("does not start a worker when the analytics store is unconfigured", async () => {
    const queue = fakeQueue();
    const logger = silentLogger();
    const ingestion = consumer(queue, recordingStore({ configured: false }), { logger });

    const result = await ingestion.start();

    expect(result).toEqual({
      started: false,
      reason: "disabled",
      detail: "CLICKHOUSE_URL is not set",
    });
    expect(queue.starts).toBe(0);
    expect(ingestion.state).toBe("stopped");
  });

  it("connects once, runs the loop, and stops cleanly", async () => {
    const queue = fakeQueue([job("job-1", envelope("txn_a", "2025-01-14T10:32:00.000Z"))]);
    const store = recordingStore();
    const logger = silentLogger();
    const ingestion = consumer(queue, store, { logger });

    const started = await ingestion.start();
    expect(started).toEqual({ started: true });
    expect(ingestion.state).toBe("running");

    await waitFor(() => queue.completed.length === 1);
    expect(queue.starts).toBe(1);
    expect(queue.queuesCreated).toEqual([TRANSACTION_CREATED_QUEUE]);
    expect(store.batches).toHaveLength(1);
    expect(logger.entries).toContainEqual({ level: "info", message: "ingestion consumer started" });

    await ingestion.stop();

    expect(ingestion.state).toBe("stopped");
    expect(queue.stops).toBe(1);
  });

  it("is idempotent: a second start keeps one client, a second stop is a no-op", async () => {
    const queue = fakeQueue();
    const ingestion = consumer(queue, recordingStore());

    expect(await ingestion.start()).toEqual({ started: true });
    expect(await ingestion.start()).toEqual({ started: true });
    expect(queue.starts).toBe(1);

    await ingestion.stop();
    await ingestion.stop();

    expect(queue.stops).toBe(1);
  });

  it("reports a failed start without throwing or leaving a client behind", async () => {
    const logger = silentLogger();
    let created = 0;
    const ingestion = createIngestionConsumer({
      queueDatabaseUrl: "postgresql://queue/verify",
      store: recordingStore(),
      logger,
      pollIntervalMs: 5,
      createClient: () => {
        created += 1;
        return {
          async start() {
            throw new Error("connect ECONNREFUSED");
          },
          async createQueue() {},
          async fetch() {
            return [];
          },
          async complete() {},
          async fail() {},
          async stop() {},
          on() {
            return undefined;
          },
        };
      },
    });

    const result = await ingestion.start();

    expect(result).toEqual({ started: false, reason: "failed", detail: "connect ECONNREFUSED" });
    expect(ingestion.state).toBe("stopped");
    expect(created).toBe(1);
    expect(logger.entries).toContainEqual({
      level: "error",
      message: "ingestion consumer could not start",
    });

    // A later start retries instead of failing forever on a cached error.
    expect(await ingestion.start()).toEqual({
      started: false,
      reason: "failed",
      detail: "connect ECONNREFUSED",
    });
    expect(created).toBe(2);
  });

  it("cuts an idle wait short on stop", async () => {
    const queue = fakeQueue();
    const ingestion = consumer(queue, recordingStore(), { pollIntervalMs: 60_000 });

    await ingestion.start();
    await waitFor(() => queue.fetches >= 1);

    const startedAt = Date.now();
    await ingestion.stop();

    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(ingestion.state).toBe("stopped");
  });
});

describe("createIngestionConsumer: micro-batches", () => {
  it("applies a batch in occurrence order, not arrival order", async () => {
    const queue = fakeQueue([
      job("job-3", envelope("txn_c", "2025-03-01T09:00:00.000Z")),
      job("job-1", envelope("txn_a", "2025-01-14T10:32:00.000Z")),
      job("job-4", envelope("txn_d", "2025-03-01T09:00:00.000Z")),
      job("job-2", envelope("txn_b", "2025-02-03T18:05:00.000Z")),
    ]);
    const store = recordingStore();
    const ingestion = consumer(queue, store);

    const outcome = await ingestion.pollOnce();

    expect(outcome).toEqual({ received: 4, processed: 4, dropped: 0, outcomeReceived: 0, outcomeProcessed: 0, outcomeDropped: 0 });
    // `txn_c` and `txn_d` share an occurrence time, so the transaction id breaks
    // the tie exactly like the reference pipeline does.
    expect(store.batches[0].rows.map((row) => row.transactionId)).toEqual([
      "txn_a",
      "txn_b",
      "txn_c",
      "txn_d",
    ]);
    expect(queue.completed).toEqual([["job-3", "job-1", "job-4", "job-2"]]);
    expect(queue.failed).toEqual([]);
  });

  it("orders within one fetch only; it does not reorder across batches", async () => {
    const queue = fakeQueue([
      job("job-1", envelope("txn_a", "2025-01-14T10:32:00.000Z")),
      job("job-2", envelope("txn_b", "2025-02-03T18:05:00.000Z")),
      job("job-3", envelope("txn_c", "2025-03-01T09:00:00.000Z")),
    ]);
    const store = recordingStore();
    const ingestion = consumer(queue, store, { batchSize: 2 });

    expect(await ingestion.pollOnce()).toMatchObject({ received: 2, processed: 2 });
    expect(await ingestion.pollOnce()).toMatchObject({ received: 1, processed: 1 });

    expect(store.batches.map((batch) => batch.rows.map((row) => row.transactionId))).toEqual([
      ["txn_a", "txn_b"],
      ["txn_c"],
    ]);
  });

  it("advances the watermark with the newest publication time and its event id", async () => {
    const queue = fakeQueue([
      job(
        "job-1",
        envelope("txn_a", "2025-01-14T10:32:00.000Z", {
          publishedAt: "2025-01-15T12:00:02.000Z",
        }),
      ),
      job(
        "job-2",
        envelope("txn_b", "2025-02-03T18:05:00.000Z", {
          publishedAt: "2025-01-15T12:00:01.000Z",
        }),
      ),
    ]);
    const store = recordingStore();
    const ingestion = consumer(queue, store);

    await ingestion.pollOnce();

    expect(store.batches[0].progress).toEqual({
      processedCount: 2,
      lastProcessedEventAt: new Date("2025-01-15T12:00:02.000Z"),
      lastEventId: "event-txn_a",
    });
  });

  it("keeps every duplicate delivery as a processed event, not as a separate row", async () => {
    const data = envelope("txn_a", "2025-01-14T10:32:00.000Z");
    const queue = fakeQueue([job("job-1", data), job("job-2", data)]);
    const store = recordingStore();
    const ingestion = consumer(queue, store);

    const outcome = await ingestion.pollOnce();

    expect(outcome).toEqual({ received: 2, processed: 2, dropped: 0, outcomeReceived: 0, outcomeProcessed: 0, outcomeDropped: 0 });
    // The store upserts by transaction id, so the same row is written twice.
    expect(store.batches[0].rows.map((row) => row.transactionId)).toEqual(["txn_a", "txn_a"]);
    expect(store.batches[0].progress.processedCount).toBe(2);
  });

  it("drops an unknown schema version and keeps processing the batch", async () => {
    const logger = silentLogger();
    const queue = fakeQueue([
      job("job-1", { ...envelope("txn_v2", "2025-01-14T10:32:00.000Z"), schemaVersion: 2 }),
      job("job-2", envelope("txn_a", "2025-01-14T10:32:00.000Z")),
    ]);
    const store = recordingStore();
    const ingestion = consumer(queue, store, { logger });

    const outcome = await ingestion.pollOnce();

    expect(outcome).toEqual({ received: 2, processed: 1, dropped: 1, outcomeReceived: 0, outcomeProcessed: 0, outcomeDropped: 0 });
    expect(store.batches[0].rows.map((row) => row.transactionId)).toEqual(["txn_a"]);
    // A dropped event never advances the watermark: the gap stays visible.
    expect(store.batches[0].progress).toEqual({
      processedCount: 1,
      lastProcessedEventAt: new Date("2025-01-15T12:00:00.000Z"),
      lastEventId: "event-txn_a",
    });
    expect(queue.completed).toEqual([["job-1", "job-2"]]);
    expect(logger.entries).toContainEqual({ level: "warn", message: "dropping ingestion event" });
  });

  it("drops an invalid payload and keeps processing the batch", async () => {
    const logger = silentLogger();
    const queue = fakeQueue([
      job("job-1", { eventType: "TransactionCreated", schemaVersion: 1, transaction: {} }),
      job("job-2", { not: "an event" }),
      job("job-3", envelope("txn_a", "2025-01-14T10:32:00.000Z")),
    ]);
    const store = recordingStore();
    const ingestion = consumer(queue, store, { logger });

    const outcome = await ingestion.pollOnce();

    expect(outcome).toEqual({ received: 3, processed: 1, dropped: 2, outcomeReceived: 0, outcomeProcessed: 0, outcomeDropped: 0 });
    expect(store.batches[0].rows).toHaveLength(1);
    expect(queue.completed).toEqual([["job-1", "job-2", "job-3"]]);
    expect(store.batches[0].progress.processedCount).toBe(1);
  });

  it("completes a batch that held nothing processable without writing", async () => {
    const queue = fakeQueue([job("job-1", null), job("job-2", "not json")]);
    const store = recordingStore();
    const ingestion = consumer(queue, store);

    const outcome = await ingestion.pollOnce();

    expect(outcome).toEqual({ received: 2, processed: 0, dropped: 2, outcomeReceived: 0, outcomeProcessed: 0, outcomeDropped: 0 });
    expect(store.batches).toHaveLength(0);
    expect(queue.completed).toEqual([["job-1", "job-2"]]);
    expect(queue.failed).toEqual([]);
  });

  it("writes nothing when the queue is empty", async () => {
    const queue = fakeQueue();
    const store = recordingStore();
    const ingestion = consumer(queue, store);

    expect(await ingestion.pollOnce()).toEqual({ received: 0, processed: 0, dropped: 0, outcomeReceived: 0, outcomeProcessed: 0, outcomeDropped: 0 });
    expect(store.batches).toHaveLength(0);
    expect(queue.completed).toEqual([]);
    expect(queue.fetches).toBe(1);
  });

  it("fails the whole batch and rethrows when the analytics store rejects it", async () => {
    const queue = fakeQueue([
      job("job-1", envelope("txn_a", "2025-01-14T10:32:00.000Z")),
      job("job-2", envelope("txn_b", "2025-02-03T18:05:00.000Z")),
    ]);
    const ingestion = consumer(queue, recordingStore({ failTimes: 1 }));

    await expect(ingestion.pollOnce()).rejects.toThrow("analytics store unavailable");
    expect(queue.failed).toEqual([["job-1", "job-2"]]);
    expect(queue.completed).toEqual([]);
  });

  it("keeps consuming after a failed batch", async () => {
    const logger = silentLogger();
    const queue = fakeQueue([
      job("job-1", envelope("txn_a", "2025-01-14T10:32:00.000Z")),
      job("job-2", envelope("txn_b", "2025-02-03T18:05:00.000Z")),
    ]);
    const store = recordingStore({ failTimes: 1 });
    const ingestion = consumer(queue, store, { logger, batchSize: 1 });

    await ingestion.start();
    await waitFor(() => queue.failed.length === 1 && queue.completed.length === 1);
    await ingestion.stop();

    expect(queue.failed).toEqual([["job-1"]]);
    expect(queue.completed).toEqual([["job-2"]]);
    expect(store.batches).toHaveLength(1);
    expect(logger.entries).toContainEqual({ level: "error", message: "ingestion batch failed" });
  });

  it("connects lazily on the first poll, without a worker", async () => {
    const queue = fakeQueue([job("job-1", envelope("txn_a", "2025-01-14T10:32:00.000Z"))]);
    const ingestion = consumer(queue, recordingStore());

    expect(ingestion.state).toBe("stopped");
    expect(queue.starts).toBe(0);

    await ingestion.pollOnce();

    expect(queue.starts).toBe(1);
    expect(ingestion.state).toBe("stopped");
    await ingestion.stop();
  });
});

describe("createIngestionConsumer: outcome micro-batches", () => {
  it("drains both queues in one poll and advances an independent outcome watermark", async () => {
    const logger = silentLogger();
    const queue = fakeQueue(
      [job("txn-job", envelope("txn_a", "2025-01-14T10:32:00.000Z"))],
      [
        job(
          "outcome-job",
          outcomeEnvelope("outcome_a", "txn_a", { publishedAt: "2025-01-15T12:00:09.000Z" }),
        ),
      ],
    );
    const store = recordingStore();
    const outcomeStore = recordingOutcomeStore();
    const ingestion = consumer(queue, store, {
      outcomeStore,
      logger,
      featureVersion: "features-v1",
    });

    const outcome = await ingestion.pollOnce();

    expect(outcome).toEqual({
      received: 1,
      processed: 1,
      dropped: 0,
      outcomeReceived: 1,
      outcomeProcessed: 1,
      outcomeDropped: 0,
    });
    expect(queue.queuesCreated).toEqual([TRANSACTION_CREATED_QUEUE, OUTCOME_OBSERVED_QUEUE]);
    expect(store.batches[0]?.progress.processedCount).toBe(1);
    // The outcome watermark names the outcome event, not the transaction event.
    expect(outcomeStore.batches[0]?.progress).toEqual({
      processedCount: 1,
      lastProcessedEventAt: new Date("2025-01-15T12:00:09.000Z"),
      lastEventId: "event-outcome_a",
    });
    expect(outcomeStore.batches[0]?.rows).toEqual([
      {
        outcomeId: "outcome_a",
        transactionId: "txn_a",
        source: "chargeback",
        outcome: "bad",
        riskType: "velocity",
        observedAt: new Date("2025-04-14T10:32:00.000Z"),
        amountCents: 4_200,
      },
    ]);
    expect(queue.completed).toEqual([["txn-job"]]);
    expect(queue.outcomeCompleted).toEqual([["outcome-job"]]);
  });

  it("keeps every duplicate outcome delivery as a processed event; the store collapses the row", async () => {
    const data = outcomeEnvelope("outcome_dup", "txn_a");
    const queue = fakeQueue([], [job("job-1", data), job("job-2", data)]);
    const outcomeStore = recordingOutcomeStore();
    const ingestion = consumer(queue, recordingStore(), { outcomeStore });

    const outcome = await ingestion.pollOnce();

    expect(outcome).toEqual({
      received: 0,
      processed: 0,
      dropped: 0,
      outcomeReceived: 2,
      outcomeProcessed: 2,
      outcomeDropped: 0,
    });
    expect(outcomeStore.batches[0]?.rows.map((row) => row.outcomeId)).toEqual([
      "outcome_dup",
      "outcome_dup",
    ]);
    // A duplicate delivery counts again; the replica's logical row does not grow.
    expect(outcomeStore.batches[0]?.progress.processedCount).toBe(2);
    expect(queue.outcomeCompleted).toEqual([["job-1", "job-2"]]);
  });

  it("drops an unknown outcome version and invalid payloads without touching the replica", async () => {
    const logger = silentLogger();
    const queue = fakeQueue([], [
      job("job-v2", outcomeEnvelope("outcome_v2", "txn_a", { schemaVersion: 2 })),
      job("job-bad", { eventType: "OutcomeObserved", schemaVersion: 1, outcome: {} }),
      job("job-null", null),
      job("job-ok", outcomeEnvelope("outcome_a", "txn_a")),
    ]);
    const outcomeStore = recordingOutcomeStore();
    const ingestion = consumer(queue, recordingStore(), { outcomeStore, logger });

    const outcome = await ingestion.pollOnce();

    expect(outcome).toEqual({
      received: 0,
      processed: 0,
      dropped: 0,
      outcomeReceived: 4,
      outcomeProcessed: 1,
      outcomeDropped: 3,
    });
    expect(outcomeStore.batches).toHaveLength(1);
    expect(outcomeStore.batches[0]?.rows.map((row) => row.outcomeId)).toEqual(["outcome_a"]);
    // A dropped event never advances the outcome watermark: the gap stays visible.
    expect(outcomeStore.batches[0]?.progress.processedCount).toBe(1);
    expect(queue.outcomeCompleted).toEqual([["job-v2", "job-bad", "job-null", "job-ok"]]);
    expect(logger.entries).toContainEqual({ level: "warn", message: "dropping outcome event" });
  });

  it("fails the outcome jobs and rethrows when the replica rejects the batch", async () => {
    const queue = fakeQueue(
      [job("txn-job", envelope("txn_a", "2025-01-14T10:32:00.000Z"))],
      [job("outcome-job", outcomeEnvelope("outcome_a", "txn_a"))],
    );
    const ingestion = consumer(queue, recordingStore(), {
      outcomeStore: recordingOutcomeStore({ failTimes: 1 }),
    });

    await expect(ingestion.pollOnce()).rejects.toThrow("outcome replica unavailable");

    // The transaction batch already committed and was completed; only the
    // outcome jobs are terminal failures.
    expect(queue.completed).toEqual([["txn-job"]]);
    expect(queue.outcomeFailed).toEqual([["outcome-job"]]);
    expect(queue.outcomeCompleted).toEqual([]);
  });

  it("leaves the transaction queue alone when only outcome events are queued", async () => {
    const queue = fakeQueue([], [job("outcome-job", outcomeEnvelope("outcome_a", "txn_a"))]);
    const store = recordingStore();
    const outcomeStore = recordingOutcomeStore();
    const ingestion = consumer(queue, store, { outcomeStore });

    await ingestion.pollOnce();

    expect(store.batches).toHaveLength(0);
    expect(outcomeStore.batches).toHaveLength(1);
    expect(queue.completed).toEqual([]);
    expect(queue.outcomeCompleted).toEqual([["outcome-job"]]);
  });

  it("does not poll the outcome queue when no outcome store is wired", async () => {
    const queue = fakeQueue([], [job("outcome-job", outcomeEnvelope("outcome_a", "txn_a"))]);
    const ingestion = consumer(queue, recordingStore());

    const outcome = await ingestion.pollOnce();

    expect(outcome).toEqual({
      received: 0,
      processed: 0,
      dropped: 0,
      outcomeReceived: 0,
      outcomeProcessed: 0,
      outcomeDropped: 0,
    });
    expect(queue.fetches).toBe(1);
    expect(queue.queuesCreated).toEqual([TRANSACTION_CREATED_QUEUE]);
    expect(queue.outcomeCompleted).toEqual([]);
  });
});

describe("orderByOccurrence", () => {
  function event(transactionId: string, occurredAt: string): IngestedEvent {
    return {
      eventId: `event-${transactionId}`,
      publishedAt: new Date("2025-01-15T12:00:00.000Z"),
      transaction: {
        id: transactionId,
        occurredAt: new Date(occurredAt),
        amountCents: 100,
        currency: "USD",
        description: "row",
        isStory: false,
        employee: {
          id: "emp_001",
          name: "Avery Chen",
          departmentId: "dep_eng",
          departmentName: "Engineering",
          seniority: "IC",
          country: "US",
        },
        merchant: {
          id: "mer_001",
          name: "Northwind meals 001",
          category: "meals",
          country: "US",
          approvedVendor: false,
        },
        riskScore: null,
        riskEngineVersion: null,
        riskScoreAsOf: null,
      },
    };
  }

  it("sorts by occurrence time, then by transaction id", () => {
    const ordered = orderByOccurrence([
      event("txn_b", "2025-01-14T10:32:00.000Z"),
      event("txn_d", "2025-01-14T10:32:00.000Z"),
      event("txn_a", "2025-01-13T23:59:00.000Z"),
      event("txn_c", "2025-01-14T10:32:00.000Z"),
    ]);

    expect(ordered.map((item) => item.transaction.id)).toEqual([
      "txn_a",
      "txn_b",
      "txn_c",
      "txn_d",
    ]);
  });

  it("does not mutate the input", () => {
    const input = [event("txn_b", "2025-02-01T00:00:00.000Z"), event("txn_a", "2025-01-01T00:00:00.000Z")];
    const copy = [...input];

    orderByOccurrence(input);

    expect(input).toEqual(copy);
  });
});
