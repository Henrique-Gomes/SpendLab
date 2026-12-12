/**
 * Ingestion consumer against a real ClickHouse store and a real `db-queue`.
 *
 * The suite is skipped unless `CLICKHOUSE_TEST_URL` points at a disposable
 * ClickHouse database (bootstrapped by the suite) and `QUEUE_TEST_DATABASE_URL`
 * at an empty `db-queue` where pg-boss migrates its own `pgboss` schema:
 *
 *   CLICKHOUSE_TEST_URL=http://127.0.0.1:8123 CLICKHOUSE_TEST_DATABASE=spendlab_test \
 *   QUEUE_TEST_DATABASE_URL=postgresql://... \
 *     npx vitest run apps/simopt/src/ingest/ingest.integration.test.ts
 *
 * Jobs are inserted the way the ledger publisher inserts them (one
 * `TransactionCreated` v1 envelope per job, `retryLimit: 0`), so the consumer is
 * exercised through pg-boss itself rather than through a fake. Assertions read
 * ClickHouse with `FINAL` — the same view every service read uses — and the queue
 * with plain `pg` queries. Neither store may be the sandbox: every case truncates
 * both, and the helper refuses the production database name.
 */

import { PgBoss } from "pg-boss";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FEATURE_VERSION } from "@spendlab/domain/features";
import {
  createIngestionConsumer,
  type BatchOutcome,
  type IngestionConsumer,
} from "./consumer.js";
import { TRANSACTION_CREATED_QUEUE } from "./event.js";
import type { FeatureRowInput } from "./feature-row.js";
import { createClickHouseFeatureStore } from "./clickhouse-store.js";
import type { FeatureStore, IngestProgress } from "./store.js";
import { createClickHouseAnalyticsReader } from "../sim/clickhouse-analytics.js";
import type { FeatureRow } from "../sim/types.js";
import {
  openTestClickHouse,
  testClickHouseSettings,
  testClickHouseUrl,
  truncateAnalytics,
  type TestClickHouse,
} from "../clickhouse/test-support.js";
import { readIngestWatermark } from "../analytics/dataset.js";

const QUEUE_DATABASE_URL = process.env.QUEUE_TEST_DATABASE_URL?.trim();

const describeWithStores =
  testClickHouseUrl() === undefined ||
  QUEUE_DATABASE_URL === undefined ||
  QUEUE_DATABASE_URL.length === 0
    ? describe.skip
    : describe;

/** Fields a case can override on the otherwise complete envelope. */
interface EventOverrides {
  eventId?: string;
  publishedAt?: string;
  schemaVersion?: number;
  occurredAt?: string;
  amountCents?: number;
  currency?: string;
  isStory?: boolean;
  employeeCountry?: string;
  merchantCountry?: string;
  approvedVendor?: boolean;
  riskScore?: number | null;
  riskEngineVersion?: string | null;
  riskScoreAsOf?: string | null;
}

/** One stored `TransactionCreated` v1 envelope. */
function transactionCreated(
  transactionId: string,
  overrides: EventOverrides = {},
): Record<string, unknown> {
  return {
    eventType: "TransactionCreated",
    schemaVersion: overrides.schemaVersion ?? 1,
    eventId: overrides.eventId ?? `event-${transactionId}`,
    publishedAt: overrides.publishedAt ?? "2025-01-15T12:00:00.000Z",
    transaction: {
      id: transactionId,
      occurredAt: overrides.occurredAt ?? "2025-01-14T10:32:00.000Z",
      amountCents: overrides.amountCents ?? 4_200,
      currency: overrides.currency ?? "USD",
      description: "Team lunch",
      isStory: overrides.isStory ?? false,
      employee: {
        id: "emp_001",
        name: "Avery Chen",
        departmentId: "dep_eng",
        departmentName: "Engineering",
        seniority: "IC",
        country: overrides.employeeCountry ?? "US",
      },
      merchant: {
        id: "mer_001",
        name: "Northwind meals 001",
        category: "meals",
        country: overrides.merchantCountry ?? "US",
        approvedVendor: overrides.approvedVendor ?? false,
      },
      riskScore: overrides.riskScore ?? null,
      riskEngineVersion: overrides.riskEngineVersion ?? null,
      riskScoreAsOf: overrides.riskScoreAsOf ?? null,
    },
  };
}

interface RecordedBatch {
  transactionIds: string[];
  progress: IngestProgress;
}

/** The real store with its ordered batches recorded before the write. */
function recordingStore(inner: FeatureStore, batches: RecordedBatch[]): FeatureStore {
  return {
    get configured(): boolean {
      return inner.configured;
    },
    envVar: inner.envVar,
    async applyBatch(rows: readonly FeatureRowInput[], progress: IngestProgress): Promise<void> {
      batches.push({ transactionIds: rows.map((row) => row.transactionId), progress });
      await inner.applyBatch(rows, progress);
    },
    close: () => inner.close(),
  };
}

describeWithStores("ingestion consumer (ClickHouse analytics + queue)", () => {
  const queueUrl = QUEUE_DATABASE_URL as string;

  let ch: TestClickHouse;
  let queue: Pool;
  /** Producer side: inserts jobs the way the ledger publisher does. */
  let producer: PgBoss;
  let store: FeatureStore;
  let consumer: IngestionConsumer;
  let recorded: RecordedBatch[];

  async function tableExists(qualifiedName: string): Promise<boolean> {
    const { rows } = await queue.query<{ exists: boolean }>(
      "SELECT to_regclass($1) IS NOT NULL AS exists",
      [qualifiedName],
    );
    return rows[0]?.exists === true;
  }

  /** Insert envelopes in the given (arrival) order. */
  async function publish(data: Record<string, unknown>[]): Promise<void> {
    const ids = await producer.insert(
      TRANSACTION_CREATED_QUEUE,
      data.map((envelope) => ({ retryLimit: 0, data: envelope })),
      { returnId: true },
    );
    if (ids === null || ids.length !== data.length) {
      throw new Error("the queue did not accept every test job");
    }
  }

  /** Every logical row, in reference order, read with `FINAL`. */
  async function featureRows(): Promise<FeatureRow[]> {
    const reader = createClickHouseAnalyticsReader({ settings: ch.settings });
    try {
      const { rows } = await reader.loadFeatureRows();
      return rows;
    } finally {
      await reader.close();
    }
  }

  /** The row count after `FINAL` (empty stores are not an error here). */
  async function featureRowCount(): Promise<number> {
    const [row] = await ch.executor.query<{ count: number | string }>(
      `SELECT count() AS count FROM ${ch.settings.database}.policy_feature_rows FINAL`,
    );
    return Number(row?.count ?? 0);
  }

  async function ingestState() {
    return readIngestWatermark({ executor: ch.executor, database: ch.settings.database });
  }

  async function jobStates(): Promise<string[]> {
    const { rows } = await queue.query<{ state: string }>(
      "SELECT state FROM pgboss.job ORDER BY created_on, id",
    );
    return rows.map((row) => row.state);
  }

  beforeAll(async () => {
    ch = await openTestClickHouse();
    queue = new Pool({ connectionString: queueUrl, max: 2 });
    await queue.query("SELECT 1");

    producer = new PgBoss({ connectionString: queueUrl, schema: "pgboss" });
    await producer.start();
    await producer.createQueue(TRANSACTION_CREATED_QUEUE, {
      retryLimit: 0,
      retryDelay: 0,
      retryBackoff: false,
    });

    recorded = [];
    store = recordingStore(
      createClickHouseFeatureStore({ settings: testClickHouseSettings() }),
      recorded,
    );
    consumer = createIngestionConsumer({
      queueDatabaseUrl: queueUrl,
      store,
      batchSize: 100,
      pollIntervalMs: 50,
    });
  });

  beforeEach(async () => {
    recorded.length = 0;
    await truncateAnalytics(ch);
    if (await tableExists("pgboss.job")) {
      await queue.query("TRUNCATE TABLE pgboss.job");
    }
    if (await tableExists("pgboss.archive")) {
      await queue.query("TRUNCATE TABLE pgboss.archive");
    }
  });

  afterAll(async () => {
    await consumer?.stop();
    await store?.close();
    await ch?.close();
    await producer?.stop({ graceful: false, timeout: 2_000 });
    await queue?.end();
  });

  it("processes a micro-batch in occurrence order, not queue arrival order", async () => {
    await publish([
      transactionCreated("txn_c", { occurredAt: "2025-03-01T09:00:00.000Z" }),
      transactionCreated("txn_a", { occurredAt: "2025-01-14T10:32:00.000Z" }),
      transactionCreated("txn_d", { occurredAt: "2025-03-01T09:00:00.000Z" }),
      transactionCreated("txn_b", { occurredAt: "2025-02-03T18:05:00.000Z" }),
    ]);

    const outcome = await consumer.pollOnce();

    expect(outcome).toEqual({ received: 4, processed: 4, dropped: 0, outcomeReceived: 0, outcomeProcessed: 0, outcomeDropped: 0 });
    // One ordered batch reached the store: occurredAt ascending, id breaking ties.
    expect(recorded.map((batch) => batch.transactionIds)).toEqual([
      ["txn_a", "txn_b", "txn_c", "txn_d"],
    ]);
    // ... and ClickHouse `FINAL` returns them in that order.
    expect((await featureRows()).map((row) => row.transactionId)).toEqual([
      "txn_a",
      "txn_b",
      "txn_c",
      "txn_d",
    ]);
    expect(await jobStates()).toEqual(["completed", "completed", "completed", "completed"]);

    // One publish time per ledger request, so every event ties on `publishedAt`;
    // the watermark then names the last event in occurrence order.
    expect(await ingestState()).toEqual({
      lastProcessedEventAt: "2025-01-15T12:00:00.000Z",
      processedEventCount: 4,
      lastEventId: "event-txn_d",
      updatedAt: expect.any(String),
    });
  });

  it("collapses a duplicate delivery to one logical row under FINAL", async () => {
    const duplicate = transactionCreated("txn_dup", {
      eventId: "event-first",
      occurredAt: "2025-02-03T18:05:00.000Z",
      amountCents: 18_500,
    });
    await publish([duplicate, duplicate]);

    expect(await consumer.pollOnce()).toEqual({ received: 2, processed: 2, dropped: 0, outcomeReceived: 0, outcomeProcessed: 0, outcomeDropped: 0 });

    let rows = await featureRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ transactionId: "txn_dup", amountCents: 18_500 });
    expect((await ingestState())?.processedEventCount).toBe(2);

    // A redelivery in a later micro-batch updates the same logical row.
    await publish([{ ...duplicate, eventId: "event-second" }]);
    expect(await consumer.pollOnce()).toEqual({ received: 1, processed: 1, dropped: 0, outcomeReceived: 0, outcomeProcessed: 0, outcomeDropped: 0 });

    rows = await featureRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].transactionId).toBe("txn_dup");
    expect((await ingestState())?.processedEventCount).toBe(3);
  });

  it("drops an unknown schema version and keeps consuming", async () => {
    await publish([
      transactionCreated("txn_future", { schemaVersion: 2 }),
      transactionCreated("txn_ok"),
    ]);

    const outcome = await consumer.pollOnce();

    expect(outcome).toEqual({ received: 2, processed: 1, dropped: 1, outcomeReceived: 0, outcomeProcessed: 0, outcomeDropped: 0 });
    expect((await featureRows()).map((row) => row.transactionId)).toEqual(["txn_ok"]);
    // The dropped event leaves a gap: the watermark counts only applied events.
    expect(await ingestState()).toMatchObject({
      lastProcessedEventAt: "2025-01-15T12:00:00.000Z",
      processedEventCount: 1,
      lastEventId: "event-txn_ok",
    });
    expect(await jobStates()).toEqual(["completed", "completed"]);
  });

  it("drops invalid payloads and keeps processing the rest of the queue", async () => {
    await publish([
      { eventType: "TransactionCreated", schemaVersion: 1, eventId: "event-broken" },
      { not: "an event at all" },
      transactionCreated("txn_good", { occurredAt: "2025-04-01T08:00:00.000Z" }),
    ]);

    expect(await consumer.pollOnce()).toEqual({ received: 3, processed: 1, dropped: 2, outcomeReceived: 0, outcomeProcessed: 0, outcomeDropped: 0 });
    expect((await featureRows()).map((row) => row.transactionId)).toEqual(["txn_good"]);

    // The consumer is still alive: the next batch is processed normally.
    await publish([transactionCreated("txn_next", { occurredAt: "2025-05-01T08:00:00.000Z" })]);
    expect(await consumer.pollOnce()).toEqual({ received: 1, processed: 1, dropped: 0, outcomeReceived: 0, outcomeProcessed: 0, outcomeDropped: 0 });
    expect((await featureRows()).map((row) => row.transactionId)).toEqual([
      "txn_good",
      "txn_next",
    ]);
    expect((await ingestState())?.processedEventCount).toBe(2);
  });

  it("never rewinds the watermark when a batch arrives with older publication times", async () => {
    await publish([
      transactionCreated("txn_new", {
        eventId: "event-new",
        publishedAt: "2025-01-15T12:00:05.000Z",
        occurredAt: "2025-06-01T00:00:00.000Z",
      }),
    ]);
    expect(await consumer.pollOnce()).toMatchObject({ processed: 1 });

    await publish([
      transactionCreated("txn_late", {
        eventId: "event-late",
        publishedAt: "2025-01-15T12:00:01.000Z",
        occurredAt: "2025-01-02T00:00:00.000Z",
      }),
    ]);
    expect(await consumer.pollOnce()).toMatchObject({ processed: 1 });

    expect(await ingestState()).toMatchObject({
      lastProcessedEventAt: "2025-01-15T12:00:05.000Z",
      processedEventCount: 2,
      lastEventId: "event-new",
    });
    expect(await featureRowCount()).toBe(2);
  });

  it("writes every payload field, the UTC time features, and the recomputed features", async () => {
    await publish([
      transactionCreated("txn_rich", {
        occurredAt: "2025-02-01T18:30:00.000Z",
        amountCents: 18_500,
        currency: "EUR",
        isStory: true,
        employeeCountry: "GB",
        merchantCountry: "DE",
        approvedVendor: true,
        riskScore: 78,
        riskEngineVersion: "risk-engine-sim@1",
        riskScoreAsOf: "2025-02-01T18:30:00.000Z",
      }),
    ]);

    expect(await consumer.pollOnce()).toMatchObject({ processed: 1 });

    const [row] = await featureRows();
    expect(row).toMatchObject({
      transactionId: "txn_rich",
      featureVersion: FEATURE_VERSION,
      amountCents: 18_500,
      currency: "EUR",
      employeeId: "emp_001",
      employeeName: "Avery Chen",
      departmentId: "dep_eng",
      departmentName: "Engineering",
      seniority: "IC",
      employeeCountry: "GB",
      merchantId: "mer_001",
      merchantName: "Northwind meals 001",
      merchantCategory: "meals",
      merchantCountry: "DE",
      approvedVendor: true,
      // 2025-02-01T18:30Z is a Saturday.
      hourOfDay: 18,
      dayOfWeek: 6,
      isWeekend: true,
      isStory: true,
      countryMismatch: true,
      riskScore: 78,
      riskEngineVersion: "risk-engine-sim@1",
      // The pipeline recomputed the history-dependent columns. With one row in
      // the store, the current transaction is the whole spend window, every
      // count is zero, and the merchant has never been seen.
      employeeDailySpendCents: 18_500,
      employeeMonthlySpendCents: 18_500,
      departmentMonthlySpendCents: 18_500,
      employeeCategoryMonthlySpendCents: 18_500,
      employeeTxnCount24h: 0,
      employeeTxnCount7d: 0,
      employeeMerchantTxnCount30d: 0,
      duplicateCount48h: 0,
      amountZscore: 0,
      isNewMerchant: true,
    });
    expect(row.occurredAt.toISOString()).toBe("2025-02-01T18:30:00.000Z");
    expect(row.riskScoreAsOf?.toISOString()).toBe("2025-02-01T18:30:00.000Z");
  });

  it("fails the batch and leaves the watermark behind when the store rejects the insert", async () => {
    // Move the table away so the batch's first read fails: ClickHouse has no
    // transactions, so the contract is "the watermark does not move", which is
    // what keeps the loss visible as lag.
    await ch.executor.command(
      `RENAME TABLE ${ch.settings.database}.policy_feature_rows TO ${ch.settings.database}.policy_feature_rows_off`,
    );
    try {
      await publish([
        transactionCreated("txn_fail_a", { occurredAt: "2025-05-01T08:00:00.000Z" }),
        transactionCreated("txn_fail_b", { occurredAt: "2025-05-01T09:00:00.000Z" }),
      ]);

      await expect(consumer.pollOnce()).rejects.toThrow();

      // The jobs are terminal (retryLimit 0) and visible as failed.
      expect(await jobStates()).toEqual(["failed", "failed"]);
      // No watermark was written: the batch is a gap, not a caught-up pipeline.
      expect(await ingestState()).toMatchObject({ processedEventCount: 0 });
    } finally {
      await ch.executor.command(
        `RENAME TABLE ${ch.settings.database}.policy_feature_rows_off TO ${ch.settings.database}.policy_feature_rows`,
      );
    }

    // The store is usable again for the next batch; there is no retry of the
    // failed one (the loss is accepted and the gap stays visible).
    await publish([
      transactionCreated("txn_after", { occurredAt: "2025-05-02T08:00:00.000Z" }),
    ]);
    expect(await consumer.pollOnce()).toEqual({ received: 1, processed: 1, dropped: 0, outcomeReceived: 0, outcomeProcessed: 0, outcomeDropped: 0 });
    expect((await featureRows()).map((row) => row.transactionId)).toEqual(["txn_after"]);
    expect((await ingestState())?.processedEventCount).toBe(1);
  });

  it("fetches at most one micro-batch per poll", async () => {
    const smallBatchConsumer = createIngestionConsumer({
      queueDatabaseUrl: queueUrl,
      store,
      batchSize: 2,
      pollIntervalMs: 50,
    });
    try {
      await publish([
        transactionCreated("txn_1", { occurredAt: "2025-01-01T00:00:00.000Z" }),
        transactionCreated("txn_2", { occurredAt: "2025-01-02T00:00:00.000Z" }),
        transactionCreated("txn_3", { occurredAt: "2025-01-03T00:00:00.000Z" }),
      ]);

      const first: BatchOutcome = await smallBatchConsumer.pollOnce();
      expect(first).toEqual({ received: 2, processed: 2, dropped: 0, outcomeReceived: 0, outcomeProcessed: 0, outcomeDropped: 0 });
      expect(await smallBatchConsumer.pollOnce()).toEqual({
        received: 1,
        processed: 1,
        dropped: 0,
        outcomeReceived: 0,
        outcomeProcessed: 0,
        outcomeDropped: 0,
      });
      expect(await smallBatchConsumer.pollOnce()).toEqual({
        received: 0,
        processed: 0,
        dropped: 0,
        outcomeReceived: 0,
        outcomeProcessed: 0,
        outcomeDropped: 0,
      });
      expect(await featureRowCount()).toBe(3);
    } finally {
      await smallBatchConsumer.stop();
    }
  });
});
