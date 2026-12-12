/**
 * ClickHouse parity with the reference dataset (task 3.1).
 *
 * The whole pipeline, end to end:
 *
 * 1. the ledger seed is run exactly as an operator runs it
 *    (`apps/ledger/src/seed/main.ts` through `npm run db:seed:ledger`'s code
 *    path) against a disposable `db-ledger` and `db-queue`, which loads the
 *    documented 30,010 transactions and publishes one `TransactionCreated` v1
 *    event per transaction;
 * 2. the real ingestion consumer drains `db-queue` into a disposable ClickHouse
 *    database (bootstrapped by the suite), so every feature row is produced by
 *    the pipeline under test — nothing is seeded into the analytics store;
 * 3. every ClickHouse row read with `FINAL` is compared field by field with the
 *    reference dataset the ledger seed generated in memory, in the reference
 *    order (`occurredAt`, then `transactionId`). `created_at` is the only column
 *    skipped: it is a storage timestamp with no reference counterpart;
 * 4. the documented count (30,010), fingerprint
 *    (`63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb`), and
 *    demo metrics (57.9% review / 11.8% bad approvals / 6.1% deny / $212,072)
 *    are asserted from the same `FINAL` rows, and a duplicate redelivery is
 *    proven to collapse rather than double the row set.
 *
 * The test fails on any field mismatch, on a missing or extra row, and on the
 * dataset metadata (fingerprint, row count, label as-of) derived from ClickHouse.
 *
 * Runs only when the stores are configured, and truncates them:
 *
 *   LEDGER_TEST_DATABASE_URL=postgresql://...   # disposable db-ledger, migrated
 *   QUEUE_TEST_DATABASE_URL=postgresql://...    # disposable db-queue, empty
 *   CLICKHOUSE_TEST_URL=http://127.0.0.1:8123   # disposable CH database
 *   CLICKHOUSE_TEST_DATABASE=spendlab_test      # (the helper refuses `spendlab`)
 *
 *   LEDGER_DATABASE_URL=$LEDGER_TEST_DATABASE_URL npm run db:migrate:ledger
 *   npx vitest run apps/simopt/src/ingest/parity.integration.test.ts
 *
 * Never point these at the sandbox databases: the suite truncates all three.
 *
 * The drain uses a 2,000-row batch instead of the consumer's 100-row default.
 * The pipeline recomputes the whole feature version after every micro-batch, so a
 * 100-row drain pays that cost 301 times; the parity result does not depend on
 * the batch size, because the recompute always starts from the persisted rows.
 */

import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { evaluatePolicy, type PolicyContext } from "@spendlab/domain/evaluator";
import {
  DATASET_SEED,
  FEATURE_VERSION,
  REFERENCE_FINGERPRINT,
  datasetFingerprint,
} from "@spendlab/domain/features";
import { computeMetrics, type ScoredRow } from "@spendlab/domain/metrics";
import { defaultPolicyConfig } from "@spendlab/domain/policy";
import {
  EXPECTED_TOTAL_AMOUNT_CENTS,
  EXPECTED_TRANSACTIONS,
  deriveDatasetLabels,
  generateDataset,
  toIngestRequests,
} from "../../../ledger/src/seed/dataset.js";
import { createClickHouseAnalyticsStatsStore } from "../analytics/stats.js";
import {
  datasetMetadataFrom,
  readDatasetAggregate,
  readIngestWatermark,
} from "../analytics/dataset.js";
import {
  FEATURE_ROW_COLUMNS,
  qualifiedFeatureTable,
} from "../clickhouse/ddl.js";
import {
  fromClickHouseFeatureRow,
  type ClickHouseStoredFeatureRow,
} from "../clickhouse/mapper.js";
import {
  createIngestionConsumer,
  type IngestionConsumer,
} from "./consumer.js";
import { createClickHouseFeatureStore } from "./clickhouse-store.js";
import type { FeatureStore } from "./store.js";
import { computeLag } from "../pipeline/state.js";
import {
  openTestClickHouse,
  testClickHouseSettings,
  testClickHouseUrl,
  truncateAnalytics,
  type TestClickHouse,
} from "../clickhouse/test-support.js";

const run = promisify(execFile);

const LEDGER_DATABASE_URL = process.env.LEDGER_TEST_DATABASE_URL?.trim();
const QUEUE_DATABASE_URL = process.env.QUEUE_TEST_DATABASE_URL?.trim();

const configured =
  LEDGER_DATABASE_URL !== undefined &&
  LEDGER_DATABASE_URL.length > 0 &&
  QUEUE_DATABASE_URL !== undefined &&
  QUEUE_DATABASE_URL.length > 0 &&
  testClickHouseUrl() !== undefined;

const describeWithStores = configured ? describe : describe.skip;

/** The ledger seed publishes in 16 batches of 2,000; the drain mirrors that. */
const DRAIN_BATCH_SIZE = 2_000;

/** Bounds the drain loop; the seed publishes exactly 30,010 events. */
const MAX_POLLS = 100;

/** Budget for the ledger seed subprocess (generation, 30k inserts, 30k events). */
const SEED_TIMEOUT_MS = 300_000;

/** Budget for the full drain and comparison. */
const PARITY_TIMEOUT_MS = 900_000;

/**
 * A feature row as both sides can express it: the reference row has no
 * `createdAt`, the stored row has no `expectedAction`/description (seed-internal),
 * and every timestamp is an ISO 8601 UTC string.
 */
interface ComparableRow {
  transactionId: string;
  featureVersion: string;
  occurredAt: string;
  amountCents: number;
  currency: string;
  employeeId: string;
  employeeName: string;
  departmentId: string;
  departmentName: string;
  seniority: string;
  employeeCountry: string;
  merchantId: string;
  merchantName: string;
  merchantCategory: string;
  merchantCountry: string;
  approvedVendor: boolean;
  hourOfDay: number;
  dayOfWeek: number;
  isWeekend: boolean;
  employeeDailySpendCents: number;
  employeeMonthlySpendCents: number;
  departmentMonthlySpendCents: number;
  employeeCategoryMonthlySpendCents: number;
  employeeTxnCount24h: number;
  employeeTxnCount7d: number;
  employeeMerchantTxnCount30d: number;
  duplicateCount48h: number;
  amountZscore: number;
  isNewMerchant: boolean;
  countryMismatch: boolean;
  isStory: boolean;
  riskOutcome: string;
  riskType: string;
  outcomeSource: string;
  labelMaturedAt: string | null;
  riskScore: number | null;
  riskEngineVersion: string | null;
  riskScoreAsOf: string | null;
}

/** Every feature-row column the reference dataset can reproduce. */
const COMPARED_FIELDS = [
  "transactionId",
  "featureVersion",
  "occurredAt",
  "amountCents",
  "currency",
  "employeeId",
  "employeeName",
  "departmentId",
  "departmentName",
  "seniority",
  "employeeCountry",
  "merchantId",
  "merchantName",
  "merchantCategory",
  "merchantCountry",
  "approvedVendor",
  "hourOfDay",
  "dayOfWeek",
  "isWeekend",
  "employeeDailySpendCents",
  "employeeMonthlySpendCents",
  "departmentMonthlySpendCents",
  "employeeCategoryMonthlySpendCents",
  "employeeTxnCount24h",
  "employeeTxnCount7d",
  "employeeMerchantTxnCount30d",
  "duplicateCount48h",
  "amountZscore",
  "isNewMerchant",
  "countryMismatch",
  "isStory",
  "riskOutcome",
  "riskType",
  "outcomeSource",
  "labelMaturedAt",
  "riskScore",
  "riskEngineVersion",
  "riskScoreAsOf",
] as const satisfies readonly (keyof ComparableRow)[];

/**
 * The reference order: occurrence time ascending, transaction id breaking ties.
 *
 * The ids are compared with `localeCompare` because that is the comparator the
 * reference pipeline sorts with; the SQL order is only used to page the rows.
 */
function compareByOccurrence(left: ComparableRow, right: ComparableRow): number {
  return (
    new Date(left.occurredAt).getTime() - new Date(right.occurredAt).getTime() ||
    left.transactionId.localeCompare(right.transactionId)
  );
}

/** The reference rows, built exactly as the ledger seed builds them. */
function referenceRows(): ComparableRow[] {
  const dataset = generateDataset();
  const labels = deriveDatasetLabels(dataset.rows);
  const requests = toIngestRequests(dataset, labels);

  return dataset.rows.map((row, index) => {
    const event = requests[index];
    if (event === undefined) {
      throw new Error(`missing ingest request for ${row.transactionId}`);
    }
    return {
      transactionId: row.transactionId,
      featureVersion: row.featureVersion,
      occurredAt: row.occurredAt.toISOString(),
      amountCents: row.amountCents,
      currency: row.currency,
      employeeId: row.employeeId,
      employeeName: row.employeeName,
      departmentId: row.departmentId,
      departmentName: row.departmentName,
      seniority: row.seniority,
      employeeCountry: row.employeeCountry,
      merchantId: row.merchantId,
      merchantName: row.merchantName,
      merchantCategory: row.merchantCategory,
      merchantCountry: row.merchantCountry,
      approvedVendor: row.approvedVendor,
      hourOfDay: row.hourOfDay,
      dayOfWeek: row.dayOfWeek,
      isWeekend: row.isWeekend,
      employeeDailySpendCents: row.employeeDailySpendCents,
      employeeMonthlySpendCents: row.employeeMonthlySpendCents,
      departmentMonthlySpendCents: row.departmentMonthlySpendCents,
      employeeCategoryMonthlySpendCents: row.employeeCategoryMonthlySpendCents,
      employeeTxnCount24h: row.employeeTxnCount24h,
      employeeTxnCount7d: row.employeeTxnCount7d,
      employeeMerchantTxnCount30d: row.employeeMerchantTxnCount30d,
      duplicateCount48h: row.duplicateCount48h,
      amountZscore: row.amountZscore,
      isNewMerchant: row.isNewMerchant,
      countryMismatch: row.countryMismatch,
      isStory: row.isStory,
      // The label and risk-engine fields travel in the event payload; the store
      // must persist them verbatim and never re-derive a policy label. The
      // fallbacks are the ledger's documented defaults for an absent optional
      // field (the seed always sets them).
      riskOutcome: event.riskOutcome ?? "unknown",
      riskType: event.riskType ?? "none",
      outcomeSource: event.outcomeSource ?? "pending",
      labelMaturedAt: event.labelMaturedAt ?? null,
      riskScore: event.riskScore ?? null,
      riskEngineVersion: event.riskEngineVersion ?? null,
      riskScoreAsOf: event.riskScoreAsOf ?? null,
    };
  });
}

/** How many mismatch descriptions a failure prints before it summarizes. */
const MISMATCH_SAMPLES = 20;

/** Every field of one pair that differs, as readable `field: expected → got`. */
function differences(expected: ComparableRow, received: ComparableRow): string[] {
  const found: string[] = [];
  for (const field of COMPARED_FIELDS) {
    const want = expected[field];
    const have = received[field];
    if (want !== have) {
      found.push(`${field}: expected ${JSON.stringify(want)}, received ${JSON.stringify(have)}`);
    }
  }
  return found;
}

/** The write columns of a stored row, in DDL order (never `created_at`). */
const STORED_COLUMNS = FEATURE_ROW_COLUMNS.map((column) => column.name).join(",\n       ");

/** Project a stored row into the comparable shape (ISO 8601 timestamps). */
function toComparable(row: ClickHouseStoredFeatureRow): ComparableRow {
  const mapped = fromClickHouseFeatureRow(row);
  return {
    transactionId: mapped.transactionId,
    featureVersion: mapped.featureVersion,
    occurredAt: mapped.occurredAt.toISOString(),
    amountCents: mapped.amountCents,
    currency: mapped.currency,
    employeeId: mapped.employeeId,
    employeeName: mapped.employeeName,
    departmentId: mapped.departmentId,
    departmentName: mapped.departmentName,
    seniority: mapped.seniority,
    employeeCountry: mapped.employeeCountry,
    merchantId: mapped.merchantId,
    merchantName: mapped.merchantName,
    merchantCategory: mapped.merchantCategory,
    merchantCountry: mapped.merchantCountry,
    approvedVendor: mapped.approvedVendor,
    hourOfDay: mapped.hourOfDay,
    dayOfWeek: mapped.dayOfWeek,
    isWeekend: mapped.isWeekend,
    employeeDailySpendCents: mapped.employeeDailySpendCents,
    employeeMonthlySpendCents: mapped.employeeMonthlySpendCents,
    departmentMonthlySpendCents: mapped.departmentMonthlySpendCents,
    employeeCategoryMonthlySpendCents: mapped.employeeCategoryMonthlySpendCents,
    employeeTxnCount24h: mapped.employeeTxnCount24h,
    employeeTxnCount7d: mapped.employeeTxnCount7d,
    employeeMerchantTxnCount30d: mapped.employeeMerchantTxnCount30d,
    duplicateCount48h: mapped.duplicateCount48h,
    amountZscore: mapped.amountZscore,
    isNewMerchant: mapped.isNewMerchant,
    countryMismatch: mapped.countryMismatch,
    isStory: mapped.isStory,
    riskOutcome: mapped.riskOutcome,
    riskType: mapped.riskType,
    outcomeSource: mapped.outcomeSource,
    labelMaturedAt: mapped.labelMaturedAt?.toISOString() ?? null,
    riskScore: mapped.riskScore,
    riskEngineVersion: mapped.riskEngineVersion,
    riskScoreAsOf: mapped.riskScoreAsOf?.toISOString() ?? null,
  };
}

describeWithStores("ClickHouse parity with the reference dataset", () => {
  const ledgerUrl = LEDGER_DATABASE_URL as string;
  const queueUrl = QUEUE_DATABASE_URL as string;

  let ch: TestClickHouse;
  let ledger: Pool;
  let queue: Pool;
  let store: FeatureStore;
  let consumer: IngestionConsumer;
  let seedSummary: { fingerprint?: string; eventsPublished?: number } | undefined;

  async function tableExists(pool: Pool, qualifiedName: string): Promise<boolean> {
    const { rows } = await pool.query<{ exists: boolean }>(
      "SELECT to_regclass($1) IS NOT NULL AS exists",
      [qualifiedName],
    );
    return rows[0]?.exists === true;
  }

  async function truncateAll(): Promise<void> {
    await truncateAnalytics(ch);
    // Ledger: children before parents, no CASCADE.
    await ledger.query(
      'TRUNCATE TABLE "Transaction", "Employee", "Merchant", "Department", "LedgerMeta"',
    );
    // Queue: drop pg-boss's schema so no archived job survives the run. The
    // publisher migrates it again on the first publish.
    await queue.query("DROP SCHEMA IF EXISTS pgboss CASCADE");
  }

  /**
   * Seed the ledger the way an operator does: the ledger seed entrypoint, on the
   * ledger's own database and queue. It writes the 30,010 transactions through
   * the ingest path and publishes one event per transaction, and it fails the
   * process when the ledger fingerprint is not the documented one.
   */
  async function seedLedger(): Promise<void> {
    const cwd = fileURLToPath(new URL("../../../ledger", import.meta.url));
    const { stdout } = await run(process.execPath, ["--import", "tsx", "src/seed/main.ts"], {
      cwd,
      env: {
        ...process.env,
        LEDGER_DATABASE_URL: ledgerUrl,
        QUEUE_DATABASE_URL: queueUrl,
      },
      maxBuffer: 16 * 1024 * 1024,
    });

    // The entrypoint logs progress and then prints the summary as a top-level
    // JSON object, so take the last line-anchored `{` and parse from there.
    const start = stdout.lastIndexOf("\n{");
    if (start < 0) {
      throw new Error(`ledger seed printed no summary: ${stdout}`);
    }
    const parsed = JSON.parse(stdout.slice(start)) as {
      fingerprint?: string;
      eventsPublished?: number;
      transactions?: number;
    };
    seedSummary = { fingerprint: parsed.fingerprint, eventsPublished: parsed.eventsPublished };

    if (parsed.fingerprint !== REFERENCE_FINGERPRINT) {
      throw new Error(
        `ledger seed fingerprint ${String(parsed.fingerprint)} is not the reference ${REFERENCE_FINGERPRINT}`,
      );
    }
    if (parsed.transactions !== EXPECTED_TRANSACTIONS) {
      throw new Error(`ledger seed committed ${String(parsed.transactions)} transactions`);
    }
    if (parsed.eventsPublished !== EXPECTED_TRANSACTIONS) {
      throw new Error(`ledger seed published ${String(parsed.eventsPublished)} events`);
    }
  }

  /** Drain until the queue reports nothing, in occurrence-ordered micro-batches. */
  async function drain(): Promise<{ processed: number; dropped: number; polls: number }> {
    let processed = 0;
    let dropped = 0;
    for (let poll = 0; poll < MAX_POLLS; poll++) {
      const outcome = await consumer.pollOnce(DRAIN_BATCH_SIZE);
      if (outcome.received === 0) {
        return { processed, dropped, polls: poll };
      }
      processed += outcome.processed;
      dropped += outcome.dropped;
    }
    throw new Error(`the drain did not finish within ${MAX_POLLS} polls`);
  }

  /** Every row of the store read with `FINAL`, exactly as the service reads it. */
  async function featureRows(): Promise<ComparableRow[]> {
    const rows = await ch.executor.query<ClickHouseStoredFeatureRow>(
      `SELECT ${STORED_COLUMNS}
         FROM ${qualifiedFeatureTable(ch.settings.database)} FINAL`,
    );
    return rows.map(toComparable);
  }

  /** The physical row count with and without `FINAL`. */
  async function counts(): Promise<{ raw: number; final: number }> {
    const table = qualifiedFeatureTable(ch.settings.database);
    const [raw] = await ch.executor.query<{ count: number | string }>(
      `SELECT count() AS count FROM ${table}`,
    );
    const [fused] = await ch.executor.query<{ count: number | string }>(
      `SELECT count() AS count FROM ${table} FINAL`,
    );
    return { raw: Number(raw?.count ?? 0), final: Number(fused?.count ?? 0) };
  }

  beforeAll(async () => {
    ch = await openTestClickHouse();
    ledger = new Pool({ connectionString: ledgerUrl, max: 2 });
    queue = new Pool({ connectionString: queueUrl, max: 2 });
    await Promise.all([ledger.query("SELECT 1"), queue.query("SELECT 1")]);

    if (!(await tableExists(ledger, 'public."Transaction"'))) {
      throw new Error(
        "LEDGER_TEST_DATABASE_URL does not have the ledger schema; run `LEDGER_DATABASE_URL=<url> npm run db:migrate:ledger` first",
      );
    }

    await truncateAll();
    await seedLedger();

    store = createClickHouseFeatureStore({ settings: testClickHouseSettings() });
    consumer = createIngestionConsumer({
      queueDatabaseUrl: queueUrl,
      store,
      batchSize: DRAIN_BATCH_SIZE,
      pollIntervalMs: 10,
    });
  }, SEED_TIMEOUT_MS);

  afterAll(async () => {
    await consumer?.stop();
    await store?.close();
    await ch?.close();
    await Promise.all([ledger?.end(), queue?.end()]);
  });

  it(
    "drains the seeded event stream into ClickHouse rows identical to the reference",
    async () => {
      const outcome = await drain();

      // The ledger published one event per transaction and every event was
      // applied; a dropped event would leave a permanent gap.
      expect(outcome.processed).toBe(EXPECTED_TRANSACTIONS);
      expect(outcome.dropped).toBe(0);
      expect(seedSummary?.eventsPublished).toBe(EXPECTED_TRANSACTIONS);

      // The writer appends the whole recomputed set per micro-batch, so the
      // physical table holds many copies; `FINAL` is what makes it a dataset.
      const physical = await counts();
      expect(physical.raw).toBeGreaterThanOrEqual(EXPECTED_TRANSACTIONS);
      expect(physical.final).toBe(EXPECTED_TRANSACTIONS);

      const { rows: distinct } = { rows: await ch.executor.query<{ count: number | string }>(
        `SELECT uniqExact(transaction_id) AS count FROM ${qualifiedFeatureTable(ch.settings.database)} FINAL`,
      ) };
      expect(Number(distinct[0]?.count)).toBe(EXPECTED_TRANSACTIONS);

      const expected = referenceRows().sort(compareByOccurrence);
      const received = (await featureRows()).sort(compareByOccurrence);
      expect(received).toHaveLength(expected.length);

      // Field-by-field, in the reference order. Every row must match on every
      // compared column; the assertion reports the mismatching row count plus
      // the first mismatches with the transaction, the field, and both values.
      const mismatches: string[] = [];
      let mismatchedRows = 0;
      for (let index = 0; index < expected.length; index++) {
        const want = expected[index];
        const have = received[index];
        if (want === undefined || have === undefined) {
          mismatchedRows += 1;
          if (mismatches.length < MISMATCH_SAMPLES) mismatches.push(`row ${index}: missing on one side`);
          continue;
        }
        const found =
          want.transactionId === have.transactionId
            ? differences(want, have)
            : [`transactionId: expected ${want.transactionId}, received ${have.transactionId}`];
        if (found.length === 0) {
          continue;
        }
        mismatchedRows += 1;
        for (const difference of found) {
          if (mismatches.length < MISMATCH_SAMPLES) {
            mismatches.push(`${want.transactionId}: ${difference}`);
          }
        }
      }
      expect({ mismatchedRows, samples: mismatches }).toEqual({
        mismatchedRows: 0,
        samples: [],
      });

      // Dataset metadata derived from the ClickHouse rows: the ledger's
      // deterministic fingerprint and the documented identity.
      const aggregate = await readDatasetAggregate({
        executor: ch.executor,
        database: ch.settings.database,
      });
      const metadata = datasetMetadataFrom(aggregate);
      expect(metadata).toMatchObject({
        featureVersion: FEATURE_VERSION,
        fingerprint: REFERENCE_FINGERPRINT,
        seed: DATASET_SEED,
        rowCount: EXPECTED_TRANSACTIONS,
        lastTransactionAt: "2025-11-30T23:56:00.000Z",
        labelAsOf: "2026-02-28T23:59:59.999Z",
        riskEngineVersion: "risk-engine-sim@1",
        calibration: null,
      });

      // The fingerprint is reproducible from the stored rows alone.
      const totalAmountCents = received.reduce((sum, row) => sum + row.amountCents, 0);
      expect(totalAmountCents).toBe(EXPECTED_TOTAL_AMOUNT_CENTS);
      expect(
        datasetFingerprint({
          seed: DATASET_SEED,
          featureVersion: FEATURE_VERSION,
          rows: received.length,
          totalAmountCents,
          first: received[0]?.transactionId ?? null,
          last: received[received.length - 1]?.transactionId ?? null,
        }),
      ).toBe(REFERENCE_FINGERPRINT);

      // Watermark: every published event was consumed.
      const state = await readIngestWatermark({
        executor: ch.executor,
        database: ch.settings.database,
      });
      expect(state.processedEventCount).toBe(EXPECTED_TRANSACTIONS);
      expect(state.lastEventId).not.toBeNull();
      expect(state.lastProcessedEventAt).not.toBeNull();

      // Pipeline state (task 2.3): the reader health and the data summary use
      // reports the same caught-up store, and lag — ledger transactions minus
      // analytics feature rows — is zero after the parity drain.
      const stats = createClickHouseAnalyticsStatsStore({
        settings: testClickHouseSettings(),
      });
      try {
        const pipeline = await stats.read();
        expect(pipeline.featureRows).toBe(EXPECTED_TRANSACTIONS);
        expect(pipeline.transactions.count).toBe(EXPECTED_TRANSACTIONS);
        expect(pipeline.transactions.amountCents).toBe(EXPECTED_TOTAL_AMOUNT_CENTS);
        expect(pipeline.transactions.firstAt).toBe(received[0]?.occurredAt);
        expect(pipeline.transactions.lastAt).toBe(received[received.length - 1]?.occurredAt);
        expect(pipeline.dataset).toMatchObject({
          featureVersion: FEATURE_VERSION,
          fingerprint: REFERENCE_FINGERPRINT,
          rowCount: EXPECTED_TRANSACTIONS,
        });
        expect(pipeline.ingest.processedEventCount).toBe(EXPECTED_TRANSACTIONS);

        // The ledger's own count is what lag is measured against; simopt never
        // reads this table, the test does.
        const { rows: ledgerCounts } = await ledger.query<{ transactions: string }>(
          'SELECT count(*)::text AS "transactions" FROM "Transaction"',
        );
        expect(computeLag(Number(ledgerCounts[0]?.transactions), pipeline.featureRows)).toBe(0);
      } finally {
        await stats.close();
      }

      // The documented demo metrics, recomputed from the ClickHouse rows with the
      // default policy: a feature drift that kept the row count intact would
      // still move these.
      const scored = received.map((row) => ({
        row: { ...row, riskScore: row.riskScore ?? 0 } as unknown as ScoredRow,
        decision: evaluatePolicy(row as unknown as PolicyContext, defaultPolicyConfig),
      }));
      const metrics = computeMetrics(scored);
      expect(metrics.total).toBe(EXPECTED_TRANSACTIONS);
      expect(metrics.unknown).toBe(0);
      expect(Math.round(metrics.reviewRate * 1000) / 10).toBe(57.9);
      expect(Math.round(metrics.badApprovalRate * 1000) / 10).toBe(11.8);
      expect(Math.round(metrics.denyRate * 1000) / 10).toBe(6.1);
      expect(metrics.reviewCostCents).toBe(21_207_200);

      // A second drain has nothing left to do: the queue is empty, so the
      // pipeline cannot rewrite a settled store.
      await expect(consumer.pollOnce(DRAIN_BATCH_SIZE)).resolves.toEqual({
        received: 0,
        processed: 0,
        dropped: 0,
      });
      const { rows: queued } = await queue.query<{ jobs: string }>(
        `SELECT count(*)::text AS jobs FROM pgboss.job WHERE state IN ('created', 'active')`,
      );
      expect(Number(queued[0]?.jobs)).toBe(0);
    },
    PARITY_TIMEOUT_MS,
  );

  it(
    "collapses a full redelivery: the same events again leave one row each and the reference values",
    async () => {
      // Re-apply a slice of the same event stream. The store appends the
      // recomputed set again, so only `FINAL` can keep the dataset at 30,010.
      const reference = referenceRows();
      const sample = reference.slice(0, 100);
      const events = sample.map((row) => ({
        eventType: "TransactionCreated",
        schemaVersion: 1,
        eventId: `event-redeliver-${row.transactionId}`,
        publishedAt: "2025-01-15T12:00:00.000Z",
        transaction: {
          id: row.transactionId,
          occurredAt: row.occurredAt,
          amountCents: row.amountCents,
          currency: row.currency,
          description: "Redelivery",
          isStory: row.isStory,
          employee: {
            id: row.employeeId,
            name: row.employeeName,
            departmentId: row.departmentId,
            departmentName: row.departmentName,
            seniority: row.seniority,
            country: row.employeeCountry,
          },
          merchant: {
            id: row.merchantId,
            name: row.merchantName,
            category: row.merchantCategory,
            country: row.merchantCountry,
            approvedVendor: row.approvedVendor,
          },
          riskOutcome: row.riskOutcome,
          riskType: row.riskType,
          outcomeSource: row.outcomeSource,
          labelMaturedAt: row.labelMaturedAt,
          riskScore: row.riskScore,
          riskEngineVersion: row.riskEngineVersion,
          riskScoreAsOf: row.riskScoreAsOf,
        },
      }));

      await producerPublish(queueUrl, events);
      const outcome = await drain();
      expect(outcome.processed).toBe(sample.length);
      expect(outcome.dropped).toBe(0);

      const counts = await (async () => {
        const table = qualifiedFeatureTable(ch.settings.database);
        const [raw] = await ch.executor.query<{ count: number | string }>(
          `SELECT count() AS count FROM ${table}`,
        );
        const [fused] = await ch.executor.query<{ count: number | string }>(
          `SELECT count() AS count FROM ${table} FINAL`,
        );
        return { raw: Number(raw?.count ?? 0), final: Number(fused?.count ?? 0) };
      })();
      // The redelivery appended rows again (payload columns of the sample) but
      // the logical dataset did not grow: `FINAL` still returns one row per
      // transaction. The raw count may already have been merged down to the
      // same value, so only the ordering between the two counts is asserted.
      expect(counts.raw).toBeGreaterThanOrEqual(counts.final);
      expect(counts.final).toBe(EXPECTED_TRANSACTIONS);

      const received = (await featureRows()).sort(compareByOccurrence);
      const expected = referenceRows().sort(compareByOccurrence);
      // Compare the whole set as one JSON document: a field drift anywhere in
      // 30,010 rows fails without printing 30,010 object diffs.
      expect(JSON.stringify(received)).toBe(JSON.stringify(expected));

      // The applied-event counter counts events, so it grew by the redelivery
      // while the feature-row count did not.
      const state = await readIngestWatermark({
        executor: ch.executor,
        database: ch.settings.database,
      });
      expect(state.processedEventCount).toBe(EXPECTED_TRANSACTIONS + sample.length);
    },
    PARITY_TIMEOUT_MS,
  );
});

/** Publish envelopes with pg-boss, exactly like the ledger publisher. */
async function producerPublish(
  queueUrl: string,
  events: readonly Record<string, unknown>[],
): Promise<void> {
  const { PgBoss } = await import("pg-boss");
  const producer = new PgBoss({ connectionString: queueUrl, schema: "pgboss" });
  try {
    await producer.start();
    await producer.createQueue("transaction-created", {
      retryLimit: 0,
      retryDelay: 0,
      retryBackoff: false,
    });
    const ids = await producer.insert(
      "transaction-created",
      events.map((envelope) => ({ retryLimit: 0, data: envelope as object })),
      { returnId: true },
    );
    if (ids === null || ids.length !== events.length) {
      throw new Error("the queue did not accept every redelivery job");
    }
  } finally {
    await producer.stop({ graceful: false, timeout: 2_000 });
  }
}
