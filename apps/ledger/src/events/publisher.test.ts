import type { JobInsert, Queue } from "pg-boss";
import { describe, expect, it } from "vitest";
import type { TransactionOutcomeRecord } from "../outcomes/contract.js";
import type { IngestTransaction } from "../transactions/contract.js";
import { parseIngestRequest } from "../transactions/validate.js";
import {
  createPgBossPublisher,
  PUBLISH_CHUNK_SIZE,
  TRANSACTION_QUEUE_OPTIONS,
  type PublisherLogger,
  type QueueClient,
} from "./publisher.js";
import {
  OUTCOME_OBSERVED_QUEUE,
  type OutcomeObservedEventV1,
} from "./outcome-observed.js";
import {
  TRANSACTION_CREATED_QUEUE,
  type TransactionCreatedEventV1,
} from "./transaction-created.js";

/** Build `count` valid committed rows, in request order, through the validator. */
function committedRows(count: number): IngestTransaction[] {
  const parsed = parseIngestRequest({
    transactions: Array.from({ length: count }, (_unused, index) => ({
      id: `txn_${String(index).padStart(6, "0")}`,
      occurredAt: "2025-01-14T10:32:00.000Z",
      amountCents: 4_200 + index,
      description: `Team lunch ${index}`,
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
    })),
  });
  if (!parsed.ok) {
    throw new Error(`fixture is invalid: ${JSON.stringify(parsed.issues)}`);
  }
  return parsed.batch.transactions;
}

interface InsertCall {
  name: string;
  jobs: JobInsert[];
  returnId: boolean | undefined;
}

interface FakeState {
  started: number;
  createdQueues: { name: string; options: Omit<Queue, "name"> | undefined }[];
  inserts: InsertCall[];
  stopped: number;
  errorHandlers: ((error: unknown) => void)[];
}

interface FakeBehaviour {
  failStart?: Error;
  failInsert?: Error;
  /** 1-based insert call that throws `failInsert`; every call when omitted. */
  failInsertOnCall?: number;
}

interface FakeClient extends QueueClient {
  state: FakeState;
}

function fakeClient(behaviour: FakeBehaviour = {}): FakeClient {
  const state: FakeState = {
    started: 0,
    createdQueues: [],
    inserts: [],
    stopped: 0,
    errorHandlers: [],
  };

  return {
    state,
    async start() {
      state.started += 1;
      if (behaviour.failStart !== undefined) {
        throw behaviour.failStart;
      }
    },
    async createQueue(name, options) {
      state.createdQueues.push({ name, options });
    },
    async insert(name, jobs, options) {
      state.inserts.push({ name, jobs, returnId: options?.returnId });
      const shouldFail =
        behaviour.failInsert !== undefined &&
        (behaviour.failInsertOnCall === undefined ||
          behaviour.failInsertOnCall === state.inserts.length);
      if (shouldFail) {
        throw behaviour.failInsert;
      }
      return jobs.map((_job, index) => `job_${state.inserts.length}_${index}`);
    },
    async stop() {
      state.stopped += 1;
    },
    on(_event, handler) {
      state.errorHandlers.push(handler);
    },
  };
}

const now = new Date("2025-01-14T10:32:00.120Z");

function publisherWith(client: FakeClient, overrides: Record<string, unknown> = {}) {
  return createPgBossPublisher({
    queueDatabaseUrl: "postgresql://verify:verify@127.0.0.1:5432/queue_verify",
    createClient: () => client,
    newEventId: () => "evt_fixed",
    now: () => now,
    ...overrides,
  });
}

function eventsOf(call: InsertCall): TransactionCreatedEventV1[] {
  return call.jobs.map((job) => job.data as TransactionCreatedEventV1);
}

/** A committed outcome fixture; the publisher only serializes it. */
function outcome(id = "out_0001"): TransactionOutcomeRecord {
  return {
    id,
    transactionId: "txn_000001",
    source: "chargeback",
    outcome: "bad",
    riskType: "velocity",
    observedAt: new Date("2025-04-14T10:32:00.000Z"),
    amountCents: 4_200,
    createdAt: new Date("2025-04-14T10:33:00.000Z"),
  };
}

describe("createPgBossPublisher", () => {
  it("connects lazily and creates the ingestion queue with retries and DLQ disabled", async () => {
    const client = fakeClient();
    let factoryCalls = 0;
    const publisher = publisherWith(client, {
      createClient: () => {
        factoryCalls += 1;
        return client;
      },
    });

    expect(factoryCalls).toBe(0);
    expect(client.state.started).toBe(0);

    await publisher.publish(committedRows(1));

    expect(factoryCalls).toBe(1);
    expect(client.state.started).toBe(1);
    expect(client.state.createdQueues).toEqual([
      { name: TRANSACTION_CREATED_QUEUE, options: TRANSACTION_QUEUE_OPTIONS },
      { name: OUTCOME_OBSERVED_QUEUE, options: TRANSACTION_QUEUE_OPTIONS },
    ]);
    expect(TRANSACTION_CREATED_QUEUE).toBe("transaction-created");
    expect(OUTCOME_OBSERVED_QUEUE).toBe("outcome-observed");
    expect(TRANSACTION_QUEUE_OPTIONS).toEqual({
      retryLimit: 0,
      retryDelay: 0,
      retryBackoff: false,
    });
    expect(TRANSACTION_QUEUE_OPTIONS).not.toHaveProperty("deadLetter");
  });

  it("reuses one connection across publishes", async () => {
    const client = fakeClient();
    let factoryCalls = 0;
    const publisher = publisherWith(client, {
      createClient: () => {
        factoryCalls += 1;
        return client;
      },
    });

    await publisher.publish(committedRows(1));
    await publisher.publish(committedRows(1));

    expect(factoryCalls).toBe(1);
    expect(client.state.started).toBe(1);
    expect(client.state.createdQueues).toHaveLength(2);
    expect(client.state.inserts).toHaveLength(2);
  });

  it("enqueues exactly one TransactionCreated v1 event per committed row", async () => {
    const client = fakeClient();
    const publisher = publisherWith(client);
    const rows = committedRows(2);

    const result = await publisher.publish(rows);

    expect(result).toEqual({ enqueued: 2, failed: 0, errors: [] });
    expect(client.state.inserts).toHaveLength(1);
    const [call] = client.state.inserts;
    expect(call.name).toBe(TRANSACTION_CREATED_QUEUE);
    expect(call.returnId).toBe(true);
    expect(call.jobs).toHaveLength(2);
    // No retry policy on the job either: a queue created earlier by another
    // service keeps its own defaults, so the event must opt out itself.
    expect(call.jobs.map((job) => job.retryLimit)).toEqual([0, 0]);
    expect(call.jobs.every((job) => !("deadLetter" in job))).toBe(true);

    const events = eventsOf(call);
    expect(events.map((event) => event.transaction.id)).toEqual(["txn_000000", "txn_000001"]);
    for (const event of events) {
      expect(event.schemaVersion).toBe(1);
      expect(event.eventType).toBe("TransactionCreated");
      expect(event.publishedAt).toBe("2025-01-14T10:32:00.120Z");
    }
  });

  it("chunks large batches into bounded insert calls", async () => {
    const client = fakeClient();
    const publisher = publisherWith(client);

    const result = await publisher.publish(committedRows(PUBLISH_CHUNK_SIZE + 51));

    expect(result.enqueued).toBe(PUBLISH_CHUNK_SIZE + 51);
    expect(client.state.inserts.map((call) => call.jobs.length)).toEqual([
      PUBLISH_CHUNK_SIZE,
      51,
    ]);
  });

  it("does nothing for an empty batch and never opens a connection", async () => {
    const client = fakeClient();
    let factoryCalls = 0;
    const publisher = publisherWith(client, {
      createClient: () => {
        factoryCalls += 1;
        return client;
      },
    });

    const result = await publisher.publish([]);

    expect(result).toEqual({ enqueued: 0, failed: 0, errors: [] });
    expect(factoryCalls).toBe(0);
  });

  it("reports a failed chunk instead of throwing and keeps the chunks that landed", async () => {
    const client = fakeClient({
      failInsert: new Error("connection reset by peer"),
      failInsertOnCall: 2,
    });
    const publisher = publisherWith(client);

    const result = await publisher.publish(committedRows(PUBLISH_CHUNK_SIZE + 50));

    expect(result.enqueued).toBe(PUBLISH_CHUNK_SIZE);
    expect(result.failed).toBe(50);
    expect(result.errors).toEqual(["connection reset by peer"]);
    expect(client.state.inserts.map((call) => call.jobs.length)).toEqual([
      PUBLISH_CHUNK_SIZE,
      50,
    ]);
  });

  it("reports a total insert failure against every committed row", async () => {
    const client = fakeClient({ failInsert: new Error("db-queue went away") });
    const publisher = publisherWith(client);

    const result = await publisher.publish(committedRows(3));

    expect(result).toEqual({ enqueued: 0, failed: 3, errors: ["db-queue went away"] });
  });

  it("reports a missing QUEUE_DATABASE_URL as accepted loss, not an exception", async () => {
    let factoryCalls = 0;
    const publisher = createPgBossPublisher({
      queueDatabaseUrl: undefined,
      createClient: () => {
        factoryCalls += 1;
        return fakeClient();
      },
    });

    const result = await publisher.publish(committedRows(2));

    expect(factoryCalls).toBe(0);
    expect(result.enqueued).toBe(0);
    expect(result.failed).toBe(2);
    expect(result.errors[0]).toContain("QUEUE_DATABASE_URL");
  });

  it("reconnects on the next publish after a failed start", async () => {
    const failing = fakeClient({ failStart: new Error("db-queue is unreachable") });
    const healthy = fakeClient();
    const clients = [failing, healthy];
    let factoryCalls = 0;
    const publisher = createPgBossPublisher({
      queueDatabaseUrl: "postgresql://verify:verify@127.0.0.1:1/queue_verify",
      createClient: () => clients[factoryCalls++],
      newEventId: () => "evt_fixed",
      now: () => now,
    });

    const first = await publisher.publish(committedRows(2));
    expect(first).toEqual({
      enqueued: 0,
      failed: 2,
      errors: ["db-queue is unreachable"],
    });

    const second = await publisher.publish(committedRows(2));
    expect(second).toEqual({ enqueued: 2, failed: 0, errors: [] });
    expect(factoryCalls).toBe(2);
    expect(healthy.state.started).toBe(1);
  });

  it("logs pg-boss error events through the injected logger", async () => {
    const logs: { context: Record<string, unknown>; message: string }[] = [];
    const logger: PublisherLogger = {
      error(context, message) {
        logs.push({ context, message });
      },
    };
    const client = fakeClient();
    const publisher = publisherWith(client, { logger });

    await publisher.publish(committedRows(1));
    expect(client.state.errorHandlers).toHaveLength(1);

    client.state.errorHandlers[0](new Error("listener dropped"));

    expect(logs).toHaveLength(1);
    expect(logs[0].context.err).toBe("listener dropped");
  });

  it("enqueues one OutcomeObserved v1 event per committed outcome on its own queue", async () => {
    const client = fakeClient();
    const publisher = publisherWith(client);

    const result = await publisher.publishOutcomes([outcome("out_0001"), outcome("out_0002")]);

    expect(result).toEqual({ enqueued: 2, failed: 0, errors: [] });
    expect(client.state.inserts).toHaveLength(1);
    const [call] = client.state.inserts;
    expect(call.name).toBe(OUTCOME_OBSERVED_QUEUE);
    expect(call.returnId).toBe(true);
    expect(call.jobs.map((job) => job.retryLimit)).toEqual([0, 0]);

    const events = call.jobs.map((job) => job.data as OutcomeObservedEventV1);
    expect(events.map((event) => event.outcome.id)).toEqual(["out_0001", "out_0002"]);
    for (const event of events) {
      expect(event.schemaVersion).toBe(1);
      expect(event.eventType).toBe("OutcomeObserved");
      expect(event.eventId).toBe("evt_fixed");
      expect(event.publishedAt).toBe("2025-01-14T10:32:00.120Z");
      expect(event.outcome).toMatchObject({
        transactionId: "txn_000001",
        source: "chargeback",
        outcome: "bad",
        riskType: "velocity",
        observedAt: "2025-04-14T10:32:00.000Z",
        amountCents: 4_200,
      });
    }
  });

  it("does nothing for an empty outcome batch and never opens a connection", async () => {
    const client = fakeClient();
    let factoryCalls = 0;
    const publisher = publisherWith(client, {
      createClient: () => {
        factoryCalls += 1;
        return client;
      },
    });

    await expect(publisher.publishOutcomes([])).resolves.toEqual({
      enqueued: 0,
      failed: 0,
      errors: [],
    });
    expect(factoryCalls).toBe(0);
  });

  it("reports a missing QUEUE_DATABASE_URL for outcomes as accepted loss", async () => {
    const publisher = createPgBossPublisher({ queueDatabaseUrl: undefined });

    const result = await publisher.publishOutcomes([outcome()]);

    expect(result.enqueued).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.errors[0]).toContain("QUEUE_DATABASE_URL");
  });

  it("reports a total outcome insert failure without throwing", async () => {
    const client = fakeClient({ failInsert: new Error("db-queue went away") });
    const publisher = publisherWith(client);

    const result = await publisher.publishOutcomes([outcome()]);

    expect(result).toEqual({ enqueued: 0, failed: 1, errors: ["db-queue went away"] });
  });

  it("stops a started client on close, once", async () => {
    const client = fakeClient();
    const publisher = publisherWith(client);

    await publisher.close();
    expect(client.state.stopped).toBe(0);

    await publisher.publish(committedRows(1));
    await publisher.close();
    await publisher.close();

    expect(client.state.stopped).toBe(1);
  });
});
