import { describe, expect, it } from "vitest";
import {
  createPgBossQueuePurger,
  type QueueAdminClient,
  type PgBossQueuePurgerOptions,
} from "./queue.js";
import { OUTCOME_OBSERVED_QUEUE } from "../events/outcome-observed.js";
import { TRANSACTION_CREATED_QUEUE } from "../events/transaction-created.js";

const QUEUE_URL = "postgresql://verify:verify@127.0.0.1:55433/queue_verify";

interface FakeQueue {
  /** Calls in order, across every client instance. */
  calls: string[];
  /** Clients the purger created, in order. */
  clients: number;
  clientFactory(options?: FakeClientOptions): (connectionString: string) => QueueAdminClient;
}

interface FakeClientOptions {
  startError?: Error;
}

function fakeQueue(options: FakeClientOptions = {}): FakeQueue {
  const calls: string[] = [];
  const fake: FakeQueue = {
    calls,
    clients: 0,
    clientFactory() {
      return () => {
        fake.clients += 1;
        const clientNumber = fake.clients;
        return {
          async start() {
            calls.push(`start:${clientNumber}`);
            if (options.startError && clientNumber === 1) {
              throw options.startError;
            }
          },
          async createQueue(name) {
            calls.push(`createQueue:${name}`);
          },
          async deleteAllJobs(name) {
            calls.push(`deleteAllJobs:${name ?? "*"}`);
            return null;
          },
          async stop() {
            calls.push(`stop:${clientNumber}`);
          },
          on() {
            return undefined;
          },
        };
      };
    },
  };
  return fake;
}

function buildPurger(
  queue: FakeQueue,
  overrides: Partial<PgBossQueuePurgerOptions> = {},
  counts: Record<string, number> = {
    [TRANSACTION_CREATED_QUEUE]: 30_010,
    [OUTCOME_OBSERVED_QUEUE]: 0,
  },
): {
  purger: ReturnType<typeof createPgBossQueuePurger>;
  countedUrls: string[];
  countedQueues: string[];
} {
  const countedUrls: string[] = [];
  const countedQueues: string[] = [];
  const remaining = { ...counts };
  const purger = createPgBossQueuePurger({
    queueDatabaseUrl: QUEUE_URL,
    createClient: queue.clientFactory(),
    async countJobs(connectionString, queueName) {
      countedUrls.push(connectionString);
      countedQueues.push(queueName);
      const next = remaining[queueName];
      if (next === undefined) {
        throw new Error("count failed");
      }
      return next;
    },
    ...overrides,
  });
  return { purger, countedUrls, countedQueues };
}

describe("queue purger", () => {
  it("starts pg-boss, ensures both queues, counts, and truncates them", async () => {
    const queue = fakeQueue();
    const { purger, countedUrls, countedQueues } = buildPurger(queue);

    await expect(purger.purge()).resolves.toEqual({
      transactions: 30_010,
      outcomes: 0,
    });

    expect(queue.calls).toEqual([
      "start:1",
      `createQueue:${TRANSACTION_CREATED_QUEUE}`,
      `createQueue:${OUTCOME_OBSERVED_QUEUE}`,
      `deleteAllJobs:${TRANSACTION_CREATED_QUEUE}`,
      `deleteAllJobs:${OUTCOME_OBSERVED_QUEUE}`,
    ]);
    expect(countedUrls).toEqual([QUEUE_URL, QUEUE_URL]);
    expect(countedQueues).toEqual([TRANSACTION_CREATED_QUEUE, OUTCOME_OBSERVED_QUEUE]);
    expect(queue.clients).toBe(1);
  });

  it("reuses one connection across purges", async () => {
    const queue = fakeQueue();
    const { purger } = buildPurger(queue, {}, {
      [TRANSACTION_CREATED_QUEUE]: 10,
      [OUTCOME_OBSERVED_QUEUE]: 20,
    });

    await expect(purger.purge()).resolves.toEqual({ transactions: 10, outcomes: 20 });
    await expect(purger.purge()).resolves.toEqual({ transactions: 10, outcomes: 20 });

    expect(queue.clients).toBe(1);
    expect(queue.calls.filter((call) => call.startsWith("start"))).toEqual(["start:1"]);
  });

  it("fails without a queue URL and never opens a client", async () => {
    const queue = fakeQueue();
    const { purger } = buildPurger(queue, { queueDatabaseUrl: undefined });

    await expect(purger.purge()).rejects.toThrow(/QUEUE_DATABASE_URL is not set/);
    expect(queue.clients).toBe(0);
    expect(queue.calls).toEqual([]);
  });

  it("leaves the queue untouched when the count fails", async () => {
    const queue = fakeQueue();
    const { purger } = buildPurger(queue, {}, {});

    await expect(purger.purge()).rejects.toThrow(/count failed/);
    expect(queue.calls).not.toContain(`deleteAllJobs:${TRANSACTION_CREATED_QUEUE}`);
  });

  it("does not cache a failed start and reconnects on the next purge", async () => {
    const queue = fakeQueue({ startError: new Error("connect ECONNREFUSED") });
    const { purger } = buildPurger(queue, {}, {
      [TRANSACTION_CREATED_QUEUE]: 5,
      [OUTCOME_OBSERVED_QUEUE]: 0,
    });

    await expect(purger.purge()).rejects.toThrow(/connect ECONNREFUSED/);
    await expect(purger.purge()).resolves.toEqual({ transactions: 5, outcomes: 0 });

    expect(queue.clients).toBe(2);
    expect(queue.calls).toContain("stop:1");
  });

  it("stops the client on close, and closing twice is safe", async () => {
    const queue = fakeQueue();
    const { purger } = buildPurger(queue, {}, {
      [TRANSACTION_CREATED_QUEUE]: 1,
      [OUTCOME_OBSERVED_QUEUE]: 0,
    });

    await purger.purge();
    await purger.close();
    await purger.close();

    expect(queue.calls.filter((call) => call.startsWith("stop"))).toEqual(["stop:1"]);
  });
});
