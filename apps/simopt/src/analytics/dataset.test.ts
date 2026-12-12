/**
 * Dataset identity and ingest watermark derived from ClickHouse (task 2.3).
 *
 * The post-swap contract: the fingerprint, row count, and occurrence window come
 * from the rows themselves (`FINAL`), and the transaction watermark comes from the
 * singleton `ingest_state` row. `transaction-outcomes` phase 2 adds the outcome
 * replica count and its independent `outcome_ingest_state` watermark. The
 * 30,010-row aggregate must reproduce the documented ledger fingerprint from the
 * aggregate alone.
 */

import { describe, expect, it } from "vitest";
import {
  DATASET_SEED,
  FEATURE_VERSION,
  REFERENCE_FINGERPRINT,
  datasetFingerprint,
} from "@spendlab/domain/features";
import { DEFAULT_LABEL_AS_OF } from "@spendlab/domain/labels";
import { generateDataset } from "../../../ledger/src/seed/dataset.js";
import { createFakeClickHouse } from "../clickhouse/testing.js";
import {
  EMPTY_AGGREGATE,
  datasetMetadataFrom,
  readDatasetAggregate,
  readIngestWatermark,
  readOutcomeRowCount,
  readOutcomeWatermark,
} from "./dataset.js";

describe("datasetMetadataFrom", () => {
  it("derives the documented dataset identity from the aggregate", () => {
    // The reference rows are the seed's own in-memory rows: 30,010 transactions
    // in `(occurredAt, transactionId)` order, $4,640,582.00.
    const dataset = generateDataset();
    const metadata = datasetMetadataFrom({
      featureVersion: FEATURE_VERSION,
      rowCount: dataset.rows.length,
      totalAmountCents: dataset.rows.reduce((sum, row) => sum + row.amountCents, 0),
      stories: dataset.rows.filter((row) => row.isStory).length,
      firstTransactionId: dataset.rows[0]?.transactionId ?? null,
      lastTransactionId: dataset.rows[dataset.rows.length - 1]?.transactionId ?? null,
      firstAt: dataset.rows[0]?.occurredAt.toISOString() ?? null,
      lastAt: dataset.rows[dataset.rows.length - 1]?.occurredAt.toISOString() ?? null,
      updatedAt: "2026-01-02T03:04:05.000Z",
    });

    expect(metadata).toMatchObject({
      featureVersion: FEATURE_VERSION,
      seed: DATASET_SEED,
      rowCount: 30_010,
      lastTransactionAt: "2025-11-30T23:56:00.000Z",
      labelAsOf: DEFAULT_LABEL_AS_OF.toISOString(),
      riskEngineVersion: "risk-engine-sim@1",
      calibration: null,
      updatedAt: "2026-01-02T03:04:05.000Z",
    });
    // The fingerprint is the ledger's, not a second definition.
    expect(metadata?.fingerprint).toBe(REFERENCE_FINGERPRINT);
  });

  it("returns null for an empty store", () => {
    expect(datasetMetadataFrom(EMPTY_AGGREGATE)).toBeNull();
  });

  it("computes a different fingerprint for a different row set", () => {
    const aggregate = {
      featureVersion: FEATURE_VERSION,
      rowCount: 3,
      totalAmountCents: 18_000,
      stories: 0,
      firstTransactionId: "txn_a",
      lastTransactionId: "txn_c",
      firstAt: "2025-03-10T09:00:00.000Z",
      lastAt: "2025-03-11T09:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    expect(datasetMetadataFrom(aggregate)?.fingerprint).toBe(
      datasetFingerprint({
        seed: DATASET_SEED,
        featureVersion: FEATURE_VERSION,
        rows: 3,
        totalAmountCents: 18_000,
        first: "txn_a",
        last: "txn_c",
      }),
    );
    expect(datasetMetadataFrom(aggregate)?.fingerprint).not.toBe(REFERENCE_FINGERPRINT);
  });
});

describe("readDatasetAggregate", () => {
  it("returns the empty aggregate for a store with no rows", async () => {
    const fake = createFakeClickHouse();

    await expect(
      readDatasetAggregate({ executor: fake.executor, database: "spendlab" }),
    ).resolves.toEqual(EMPTY_AGGREGATE);
  });

  it("groups by feature version and keeps the newest version's rows", async () => {
    const fake = createFakeClickHouse();
    const row = (transactionId: string, featureVersion: string, occurredAt: string, amountCents: number) => ({
      transaction_id: transactionId,
      feature_version: featureVersion,
      occurred_at: occurredAt,
      amount_cents: amountCents,
      is_story: false,
    });
    await fake.executor.insert("spendlab.policy_feature_rows", [
      row("txn_old", "features-v0", "2025-01-01 00:00:00.000", 100),
      row("txn_a", FEATURE_VERSION, "2025-02-01 00:00:00.000", 200),
      row("txn_b", FEATURE_VERSION, "2025-03-01 00:00:00.000", 300),
    ]);

    const aggregate = await readDatasetAggregate({
      executor: fake.executor,
      database: "spendlab",
    });

    expect(aggregate).toMatchObject({
      featureVersion: FEATURE_VERSION,
      rowCount: 2,
      totalAmountCents: 500,
      firstTransactionId: "txn_a",
      lastTransactionId: "txn_b",
      firstAt: "2025-02-01T00:00:00.000Z",
      lastAt: "2025-03-01T00:00:00.000Z",
    });
  });
});

describe("readIngestWatermark", () => {
  it("reports the zero state before the first batch", async () => {
    const fake = createFakeClickHouse();

    await expect(
      readIngestWatermark({ executor: fake.executor, database: "spendlab" }),
    ).resolves.toEqual({
      lastProcessedEventAt: null,
      processedEventCount: 0,
      lastEventId: null,
      updatedAt: null,
    });
  });

  it("reads the singleton row and normalizes its timestamps to ISO 8601 UTC", async () => {
    const fake = createFakeClickHouse();
    await fake.executor.insert("spendlab.ingest_state", [
      {
        last_processed_event_at: "2025-01-15 12:00:05.000",
        processed_event_count: 30_010,
        last_event_id: "event-last",
        updated_at: "2026-01-02 03:04:05.000",
      },
    ]);

    await expect(
      readIngestWatermark({ executor: fake.executor, database: "spendlab" }),
    ).resolves.toEqual({
      lastProcessedEventAt: "2025-01-15T12:00:05.000Z",
      processedEventCount: 30_010,
      lastEventId: "event-last",
      updatedAt: "2026-01-02T03:04:05.000Z",
    });
  });
});

describe("outcome replica state", () => {
  it("reports zero outcomes and the zero outcome watermark before the first batch", async () => {
    const fake = createFakeClickHouse();
    const target = { executor: fake.executor, database: "spendlab" };

    await expect(readOutcomeRowCount(target)).resolves.toBe(0);
    await expect(readOutcomeWatermark(target)).resolves.toEqual({
      lastProcessedEventAt: null,
      processedEventCount: 0,
      lastEventId: null,
      updatedAt: null,
    });
  });

  it("counts the logical outcome rows and reads the independent watermark", async () => {
    const fake = createFakeClickHouse();
    await fake.executor.insert("spendlab.transaction_outcomes", [
      {
        outcome_id: "outcome_a",
        transaction_id: "txn_a",
        source: "chargeback",
        outcome: "bad",
        risk_type: "velocity",
        observed_at: "2025-04-14 10:32:00.000",
        amount_cents: 4_200,
      },
      {
        outcome_id: "outcome_b",
        transaction_id: "txn_a",
        source: "manager_override",
        outcome: "clean",
        risk_type: "none",
        observed_at: "2025-05-01 09:00:00.000",
        amount_cents: null,
      },
    ]);
    await fake.executor.insert("spendlab.outcome_ingest_state", [
      {
        last_processed_event_at: "2025-01-15 12:00:09.000",
        processed_event_count: 2,
        last_event_id: "event-outcome-b",
        updated_at: "2026-01-02 03:04:05.000",
      },
    ]);
    // A transaction watermark in the other table must not be read as the outcome one.
    await fake.executor.insert("spendlab.ingest_state", [
      {
        last_processed_event_at: "2025-01-15 12:00:01.000",
        processed_event_count: 30_010,
        last_event_id: "event-txn-last",
        updated_at: "2026-01-02 03:04:05.000",
      },
    ]);

    const target = { executor: fake.executor, database: "spendlab" };
    await expect(readOutcomeRowCount(target)).resolves.toBe(2);
    await expect(readOutcomeWatermark(target)).resolves.toEqual({
      lastProcessedEventAt: "2025-01-15T12:00:09.000Z",
      processedEventCount: 2,
      lastEventId: "event-outcome-b",
      updatedAt: "2026-01-02T03:04:05.000Z",
    });
  });

  it("collapses a duplicate outcome id under FINAL", async () => {
    const fake = createFakeClickHouse();
    const row = {
      outcome_id: "outcome_dup",
      transaction_id: "txn_a",
      source: "chargeback",
      outcome: "bad",
      risk_type: "velocity",
      observed_at: "2025-04-14 10:32:00.000",
      amount_cents: null,
    };
    await fake.executor.insert("spendlab.transaction_outcomes", [row]);
    await fake.executor.insert("spendlab.transaction_outcomes", [row]);

    await expect(
      readOutcomeRowCount({ executor: fake.executor, database: "spendlab" }),
    ).resolves.toBe(1);
  });
});
