/**
 * Analytics parity with the reference dataset (task 4.4 acceptance).
 *
 * The whole pipeline, end to end:
 *
 * 1. the ledger seed is run exactly as an operator runs it
 *    (`apps/ledger/src/seed/main.ts` through `npm run db:seed:ledger`'s code
 *    path) against a disposable `db-ledger` and `db-queue`, which loads the
 *    documented 30,010 transactions and publishes one `TransactionCreated` v1
 *    event per transaction;
 * 2. the real ingestion consumer drains `db-queue` into a disposable
 *    `db-analytics`, so every feature row is produced by the pipeline under
 *    test — nothing is seeded into the analytics store;
 * 3. every persisted feature row is compared field by field with the reference
 *    dataset the ledger seed generated in memory, in the reference order
 *    (`occurredAt`, then `transactionId`). `createdAt` is the only column
 *    skipped: it is a storage timestamp with no reference counterpart.
 *
 * The test fails on any field mismatch, on a missing or extra row, and on the
 * dataset metadata (fingerprint, row count, seed, label as-of). It also
 * recomputes the documented demo metrics from the analytics rows, so a silent
 * feature drift cannot hide behind a matching row count.
 *
 * Runs only when all three disposable stores are configured, and truncates them:
 *
 *   LEDGER_TEST_DATABASE_URL=postgresql://...   # disposable db-ledger, migrated
 *   QUEUE_TEST_DATABASE_URL=postgresql://...    # disposable db-queue, empty
 *   ANALYTICS_TEST_DATABASE_URL=postgresql://... # disposable db-analytics, migrated
 *
 *   LEDGER_DATABASE_URL=$LEDGER_TEST_DATABASE_URL npm run db:migrate:ledger
 *   ANALYTICS_DATABASE_URL=$ANALYTICS_TEST_DATABASE_URL npm run db:migrate:analytics
 *   npx vitest run apps/simopt/src/ingest/parity.integration.test.ts
 *
 * Never point these at the sandbox databases: the suite truncates all three.
 * Run it on its own — it drops the queue's `pgboss` schema, so it cannot share
 * its disposable store pair with the consumer integration suite, which vitest
 * would otherwise run concurrently.
 *
 * The drain uses a 2,000-row batch instead of the consumer's 100-row default.
 * The pipeline recomputes the whole feature version after every micro-batch, so
 * a 100-row drain pays that cost 301 times; the parity result does not depend on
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
import { createAnalyticsStatsStore } from "../analytics/stats.js";
import { createIngestionConsumer, type IngestionConsumer } from "./consumer.js";
import { createPrismaFeatureStore, type FeatureStore } from "./store.js";
import { computeLag } from "../pipeline/state.js";

const run = promisify(execFile);

const LEDGER_DATABASE_URL = process.env.LEDGER_TEST_DATABASE_URL?.trim();
const QUEUE_DATABASE_URL = process.env.QUEUE_TEST_DATABASE_URL?.trim();
const ANALYTICS_DATABASE_URL = process.env.ANALYTICS_TEST_DATABASE_URL?.trim();

const configured =
  LEDGER_DATABASE_URL !== undefined &&
  LEDGER_DATABASE_URL.length > 0 &&
  QUEUE_DATABASE_URL !== undefined &&
  QUEUE_DATABASE_URL.length > 0 &&
  ANALYTICS_DATABASE_URL !== undefined &&
  ANALYTICS_DATABASE_URL.length > 0;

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
 * Postgres stores `DateTime` as `TIMESTAMP(3)` without a time zone holding UTC
 * wall time, and `pg` would parse such a value in the host's time zone. The
 * timestamps are therefore projected to ISO 8601 UTC text in SQL, so the
 * comparison does not depend on the test machine's zone.
 */
const ISO_UTC = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;

/**
 * A feature row as both sides can express it: the reference row has no
 * `createdAt`, the row has no `expectedAction`/description (seed-internal), and
 * every timestamp is an ISO 8601 UTC string.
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

interface FeatureMetaRecord {
  featureVersion: string;
  fingerprint: string;
  seed: number;
  rowCount: number;
  lastTransactionAt: string | null;
  labelAsOf: string | null;
  riskEngineVersion: string | null;
  calibration: unknown;
}

interface IngestStateRecord {
  lastProcessedEventAt: string | null;
  processedEventCount: number;
  lastEventId: string | null;
}

describeWithStores("analytics parity with the reference dataset", () => {
  const ledgerUrl = LEDGER_DATABASE_URL as string;
  const queueUrl = QUEUE_DATABASE_URL as string;
  const analyticsUrl = ANALYTICS_DATABASE_URL as string;

  let ledger: Pool;
  let queue: Pool;
  let analytics: Pool;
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
    // Analytics: the store under test starts empty.
    await analytics.query('TRUNCATE TABLE "PolicyFeatureRow", "IngestState", "FeatureMeta"');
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
      const outcome = await consumer.pollOnce();
      if (outcome.received === 0) {
        return { processed, dropped, polls: poll };
      }
      processed += outcome.processed;
      dropped += outcome.dropped;
    }
    throw new Error(`the drain did not finish within ${MAX_POLLS} polls`);
  }

  async function featureRows(): Promise<ComparableRow[]> {
    const { rows } = await analytics.query<ComparableRow>(
      `SELECT "transactionId", "featureVersion",
              to_char("occurredAt", ${ISO_UTC}) AS "occurredAt",
              "amountCents", "currency",
              "employeeId", "employeeName", "departmentId", "departmentName", "seniority",
              "employeeCountry",
              "merchantId", "merchantName", "merchantCategory", "merchantCountry",
              "approvedVendor",
              "hourOfDay", "dayOfWeek", "isWeekend",
              "employeeDailySpendCents", "employeeMonthlySpendCents",
              "departmentMonthlySpendCents", "employeeCategoryMonthlySpendCents",
              "employeeTxnCount24h", "employeeTxnCount7d", "employeeMerchantTxnCount30d",
              "duplicateCount48h",
              "amountZscore", "isNewMerchant", "countryMismatch", "isStory",
              "riskOutcome", "riskType", "outcomeSource",
              to_char("labelMaturedAt", ${ISO_UTC}) AS "labelMaturedAt",
              "riskScore", "riskEngineVersion",
              to_char("riskScoreAsOf", ${ISO_UTC}) AS "riskScoreAsOf"
         FROM "PolicyFeatureRow"`,
    );
    return rows;
  }

  async function featureMeta(): Promise<FeatureMetaRecord | undefined> {
    const { rows } = await analytics.query<FeatureMetaRecord>(
      `SELECT "featureVersion", "fingerprint", "seed", "rowCount",
              to_char("lastTransactionAt", ${ISO_UTC}) AS "lastTransactionAt",
              to_char("labelAsOf", ${ISO_UTC}) AS "labelAsOf",
              "riskEngineVersion", "calibration"
         FROM "FeatureMeta"
        WHERE "id" = 'current'`,
    );
    return rows[0];
  }

  async function ingestState(): Promise<IngestStateRecord | undefined> {
    const { rows } = await analytics.query<IngestStateRecord>(
      `SELECT to_char("lastProcessedEventAt", ${ISO_UTC}) AS "lastProcessedEventAt",
              "processedEventCount", "lastEventId"
         FROM "IngestState"
        WHERE "id" = 'current'`,
    );
    return rows[0];
  }

  beforeAll(async () => {
    ledger = new Pool({ connectionString: ledgerUrl, max: 2 });
    queue = new Pool({ connectionString: queueUrl, max: 2 });
    analytics = new Pool({ connectionString: analyticsUrl, max: 2 });
    await Promise.all([ledger.query("SELECT 1"), queue.query("SELECT 1"), analytics.query("SELECT 1")]);

    if (!(await tableExists(ledger, 'public."Transaction"'))) {
      throw new Error(
        "LEDGER_TEST_DATABASE_URL does not have the ledger schema; run `LEDGER_DATABASE_URL=<url> npm run db:migrate:ledger` first",
      );
    }
    if (!(await tableExists(analytics, 'public."PolicyFeatureRow"'))) {
      throw new Error(
        "ANALYTICS_TEST_DATABASE_URL does not have the analytics schema; run `ANALYTICS_DATABASE_URL=<url> npm run db:migrate:analytics` first",
      );
    }

    await truncateAll();
    await seedLedger();

    store = createPrismaFeatureStore({ analyticsDatabaseUrl: analyticsUrl });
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
    await Promise.all([ledger?.end(), queue?.end(), analytics?.end()]);
  });

  it(
    "drains the seeded event stream into feature rows identical to the reference",
    async () => {
      const outcome = await drain();

      // The ledger published one event per transaction and every event was
      // applied; a dropped event would leave a permanent gap.
      expect(outcome.processed).toBe(EXPECTED_TRANSACTIONS);
      expect(outcome.dropped).toBe(0);
      expect(seedSummary?.eventsPublished).toBe(EXPECTED_TRANSACTIONS);

      // 30,010 distinct rows, one per transaction, none missing or duplicated.
      const { rows: counts } = await analytics.query<{ rows: string; distinct: string }>(
        `SELECT count(*)::text AS rows, count(DISTINCT "transactionId")::text AS distinct
           FROM "PolicyFeatureRow"`,
      );
      expect(Number(counts[0]?.rows)).toBe(EXPECTED_TRANSACTIONS);
      expect(Number(counts[0]?.distinct)).toBe(EXPECTED_TRANSACTIONS);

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

      // Dataset metadata derived from the analytics rows: the ledger's
      // deterministic fingerprint and the documented identity.
      const meta = await featureMeta();
      expect(meta).toBeDefined();
      expect(meta).toMatchObject({
        featureVersion: FEATURE_VERSION,
        fingerprint: REFERENCE_FINGERPRINT,
        seed: DATASET_SEED,
        rowCount: EXPECTED_TRANSACTIONS,
        lastTransactionAt: "2025-11-30T23:56:00.000Z",
        labelAsOf: "2026-02-28T23:59:59.999Z",
        riskEngineVersion: "risk-engine-sim@1",
        // Calibration needs the policy configuration, so the feature pipeline
        // deliberately does not record it.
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
      const state = await ingestState();
      expect(state).toMatchObject({ processedEventCount: EXPECTED_TRANSACTIONS });
      expect(state?.lastEventId).not.toBeNull();
      expect(state?.lastProcessedEventAt).not.toBeNull();

      // Pipeline state (task 4.5): the reader health and the data summary use
      // reports the same caught-up store, and lag — ledger transactions minus
      // analytics feature rows — is zero after the parity drain.
      const stats = createAnalyticsStatsStore({ analyticsDatabaseUrl: analyticsUrl });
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

      // The documented demo metrics, recomputed from the analytics rows with the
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
      await expect(consumer.pollOnce()).resolves.toEqual({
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
});
