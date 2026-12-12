/**
 * `POST /admin/drain` service contract (task 4.6).
 *
 * The drain is the golden path's readiness seam, so its contract is narrow and
 * testable without a queue: pause a running consumer, fetch and apply micro-batches
 * of `DRAIN_BATCH_SIZE` until a fetch comes back empty, resume the consumer, and
 * report the processed count plus the pipeline's own lag. These cases cover the
 * pause/resume ownership, the batches, the bound, the failure path, and the
 * unknown-ledger rule.
 */

import { describe, expect, it } from "vitest";
import type { AnalyticsStats } from "../analytics/stats.js";
import type { BatchOutcome } from "../ingest/consumer.js";
import type { LedgerRead } from "../ledger/client.js";
import {
  createDrainService,
  DRAIN_BATCH_SIZE,
  MAX_DRAIN_FETCHES,
  type DrainIngestion,
} from "./drain.js";

const STATS: AnalyticsStats = {
  featureRows: 30_010,
  outcomeRows: 0,
  dataset: {
    featureVersion: "features-v1",
    fingerprint: "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb",
    seed: 1337,
    rowCount: 30_010,
    lastTransactionAt: "2025-11-30T23:56:00.000Z",
    labelAsOf: "2026-02-28T00:00:00.000Z",
    riskEngineVersion: "risk-engine-sim@1",
    calibration: null,
    updatedAt: "2026-01-02T03:04:05.000Z",
  },
  ingest: {
    lastProcessedEventAt: "2025-11-30T23:56:01.000Z",
    processedEventCount: 30_010,
    lastEventId: "event-last",
    updatedAt: "2026-01-02T03:04:05.000Z",
  },
  outcomeIngest: {
    lastProcessedEventAt: null,
    processedEventCount: 0,
    lastEventId: null,
    updatedAt: null,
  },
  transactions: {
    count: 30_010,
    amountCents: 464_058_200,
    firstAt: "2025-01-02T08:00:00.000Z",
    lastAt: "2025-11-30T23:56:00.000Z",
    stories: 10,
  },
};

const LEDGER_UP: LedgerRead = {
  status: "up",
  totals: {
    transactions: 30_010,
    outcomes: 0,
    employees: 107,
    merchants: 207,
    departments: 8,
    totalAmountCents: 464_058_200,
    seed: 1337,
    featureVersion: "features-v1",
    fingerprint: "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb",
    rowCount: 30_010,
    seededAt: "2026-01-02T03:04:05.000Z",
    lastTransactionAt: "2025-11-30T23:56:00.000Z",
  },
};

/**
 * A scripted consumer: `pollOnce` returns the given outcomes in order (the last
 * one repeats), and the lifecycle records what the drain did to it.
 */
interface ScriptedConsumer extends DrainIngestion {
  readonly calls: string[];
  readonly batchSizes: (number | undefined)[];
}

function scriptedConsumer(options: {
  outcomes: BatchOutcome[];
  running?: boolean;
  failure?: Error;
}): ScriptedConsumer {
  const calls: string[] = [];
  const batchSizes: (number | undefined)[] = [];
  let index = 0;
  let state: "stopped" | "running" = options.running === true ? "running" : "stopped";

  return {
    calls,
    batchSizes,
    get state() {
      return state;
    },
    async start() {
      calls.push("start");
      state = "running";
      return { started: true };
    },
    async stop() {
      calls.push("stop");
      state = "stopped";
    },
    async pollOnce(batchSize?: number): Promise<BatchOutcome> {
      calls.push("pollOnce");
      batchSizes.push(batchSize);
      if (options.failure !== undefined) {
        throw options.failure;
      }
      const outcome = options.outcomes[Math.min(index, options.outcomes.length - 1)];
      index += 1;
      return outcome ?? { received: 0, processed: 0, dropped: 0, outcomeReceived: 0, outcomeProcessed: 0, outcomeDropped: 0 };
    },
  };
}

function buildDrain(options: {
  consumer: DrainIngestion;
  stats?: AnalyticsStats | Error;
  ledger?: LedgerRead;
  batchSize?: number;
  maxFetches?: number;
}) {
  let reads = 0;
  const drain = createDrainService({
    ingestion: options.consumer,
    stats: {
      async read(): Promise<AnalyticsStats> {
        reads += 1;
        if (options.stats instanceof Error) {
          throw options.stats;
        }
        return options.stats ?? STATS;
      },
    },
    ledger: {
      async read(): Promise<LedgerRead> {
        return options.ledger ?? LEDGER_UP;
      },
    },
    ...(options.batchSize === undefined ? {} : { batchSize: options.batchSize }),
    ...(options.maxFetches === undefined ? {} : { maxFetches: options.maxFetches }),
  });
  return { drain, reads: () => reads };
}

describe("createDrainService", () => {
  it("reports zero processed events and zero lag when the queue is already empty", async () => {
    const consumer = scriptedConsumer({ outcomes: [] });
    const { drain } = buildDrain({ consumer });

    const summary = await drain.drain();

    expect(summary).toMatchObject({
      ok: true,
      processed: 0,
      received: 0,
      dropped: 0,
      batches: 0,
      featureRows: 30_010,
      fingerprint: "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb",
      lag: 0,
    });
    // One empty fetch, and the loop itself was never touched: `state` was already
    // "stopped", so the drain did not own a resume.
    expect(consumer.calls).toEqual(["pollOnce"]);
  });

  it("fetches large micro-batches until a fetch comes back empty", async () => {
    const consumer = scriptedConsumer({
      outcomes: [
        { received: 2_000, processed: 2_000, dropped: 0, outcomeReceived: 0, outcomeProcessed: 0, outcomeDropped: 0 },
        { received: 2_000, processed: 1_999, dropped: 1, outcomeReceived: 0, outcomeProcessed: 0, outcomeDropped: 0 },
        { received: 0, processed: 0, dropped: 0, outcomeReceived: 0, outcomeProcessed: 0, outcomeDropped: 0 },
      ],
    });
    const { drain } = buildDrain({ consumer });

    const summary = await drain.drain();

    expect(summary).toMatchObject({
      processed: 3_999,
      received: 4_000,
      dropped: 1,
      batches: 2,
      featureRows: 30_010,
      fingerprint: "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb",
      lag: 0,
    });
    // Every fetch asks for the documented drain batch size, not the consumer's
    // steady-state default.
    expect(consumer.batchSizes).toEqual([DRAIN_BATCH_SIZE, DRAIN_BATCH_SIZE, DRAIN_BATCH_SIZE]);
    expect(DRAIN_BATCH_SIZE).toBe(2_000);
  });

  it("pauses a running consumer and resumes it before returning", async () => {
    const consumer = scriptedConsumer({
      running: true,
      outcomes: [{ received: 2_000, processed: 2_000, dropped: 0, outcomeReceived: 0, outcomeProcessed: 0, outcomeDropped: 0 }, { received: 0, processed: 0, dropped: 0, outcomeReceived: 0, outcomeProcessed: 0, outcomeDropped: 0 }],
    });
    const { drain } = buildDrain({ consumer });

    await drain.drain();

    expect(consumer.calls).toEqual(["stop", "pollOnce", "pollOnce", "start"]);
    expect(consumer.state).toBe("running");
  });

  it("leaves a consumer that was already stopped stopped", async () => {
    const consumer = scriptedConsumer({ outcomes: [] });
    const { drain } = buildDrain({ consumer });

    await drain.drain();

    expect(consumer.calls).toEqual(["pollOnce"]);
    expect(consumer.state).toBe("stopped");
  });

  it("resumes the consumer and rethrows when a batch fails", async () => {
    const consumer = scriptedConsumer({ running: true, outcomes: [], failure: new Error("store down") });
    const { drain } = buildDrain({ consumer });

    await expect(drain.drain()).rejects.toThrow("store down");

    expect(consumer.calls).toEqual(["stop", "pollOnce", "start"]);
    expect(consumer.state).toBe("running");
  });

  it("rethrows when the analytics read after the drain fails", async () => {
    const consumer = scriptedConsumer({ outcomes: [] });
    const { drain } = buildDrain({
      consumer,
      stats: new Error("CLICKHOUSE_URL is not set"),
    });

    await expect(drain.drain()).rejects.toThrow("CLICKHOUSE_URL is not set");
  });

  it("reports lag from the row count versus the ledger and clamps a surplus to zero", async () => {
    const consumer = scriptedConsumer({ outcomes: [{ received: 2_000, processed: 2_000, dropped: 0, outcomeReceived: 0, outcomeProcessed: 0, outcomeDropped: 0 }, { received: 0, processed: 0, dropped: 0, outcomeReceived: 0, outcomeProcessed: 0, outcomeDropped: 0 }] });
    const behind = buildDrain({
      consumer,
      stats: { ...STATS, featureRows: 30_000 },
    });
    expect((await behind.drain.drain()).lag).toBe(10);

    const ahead = buildDrain({
      consumer: scriptedConsumer({ outcomes: [] }),
      stats: { ...STATS, featureRows: 30_020 },
    });
    expect((await ahead.drain.drain()).lag).toBe(0);
  });

  it("reports null lag when the ledger is unknown rather than claiming zero", async () => {
    const consumer = scriptedConsumer({ outcomes: [] });
    const { drain } = buildDrain({
      consumer,
      ledger: { status: "unknown", error: "LEDGER_URL is not set" },
    });

    expect((await drain.drain()).lag).toBeNull();
  });

  it("drains outcome events in the same loop and reports outcome lag separately", async () => {
    const consumer = scriptedConsumer({
      outcomes: [
        {
          received: 0,
          processed: 0,
          dropped: 0,
          outcomeReceived: 2,
          outcomeProcessed: 2,
          outcomeDropped: 0,
        },
        {
          received: 0,
          processed: 0,
          dropped: 0,
          outcomeReceived: 0,
          outcomeProcessed: 0,
          outcomeDropped: 0,
        },
      ],
    });
    const { drain } = buildDrain({
      consumer,
      stats: { ...STATS, outcomeRows: 1 },
      ledger: {
        status: "up",
        totals: { ...LEDGER_UP.totals, outcomes: 3 },
      },
    });

    const summary = await drain.drain();

    expect(summary).toMatchObject({
      processed: 0,
      outcomeProcessed: 2,
      outcomeReceived: 2,
      outcomeRows: 1,
      outcomeLag: 2,
      batches: 1,
      featureRows: 30_010,
      lag: 0,
    });
    // The loop stops only when both queues came back empty.
    expect(consumer.calls).toEqual(["pollOnce", "pollOnce"]);
  });

  it("bounds the loop so a runaway producer cannot hold the request open", async () => {
    const consumer = scriptedConsumer({
      outcomes: [{ received: 2_000, processed: 2_000, dropped: 0, outcomeReceived: 0, outcomeProcessed: 0, outcomeDropped: 0 }],
    });
    const { drain } = buildDrain({ consumer, maxFetches: 3 });

    const summary = await drain.drain();

    expect(summary.batches).toBe(3);
    expect(summary.processed).toBe(6_000);
    expect(consumer.calls).toEqual(["pollOnce", "pollOnce", "pollOnce"]);
    // `MAX_DRAIN_FETCHES` is the default ceiling the production drain uses.
    expect(MAX_DRAIN_FETCHES).toBe(64);
  });
});
