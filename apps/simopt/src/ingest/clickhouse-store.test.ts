/**
 * ClickHouse feature store (task 2.1).
 *
 * The store's contract, exercised against the in-memory double: one ordered batch
 * appends the full recomputed row set (never the no-history placeholder), a
 * redelivery collapses to one logical row under `FINAL`, the watermark advances
 * monotonically and counts applied events, and the event-provided label fields are
 * persisted verbatim — the pipeline never derives a policy label.
 */

import { describe, expect, it } from "vitest";
import { DEFAULT_LABEL_AS_OF } from "@spendlab/domain/labels";
import { FEATURE_VERSION } from "@spendlab/domain/features";
import { createFakeClickHouse } from "../clickhouse/testing.js";
import { createClickHouseFeatureStore } from "./clickhouse-store.js";
import { buildFeatureRow } from "./feature-row.js";
import type { IngestedEvent } from "./event.js";
import type { IngestProgress } from "./store.js";

function event(
  transactionId: string,
  occurredAt: string,
  overrides: Partial<IngestedEvent["transaction"]> = {},
): IngestedEvent {
  return {
    eventId: `event-${transactionId}`,
    publishedAt: new Date("2025-01-15T12:00:00.000Z"),
    transaction: {
      id: transactionId,
      occurredAt: new Date(occurredAt),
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
      riskOutcome: "bad",
      riskType: "velocity",
      outcomeSource: "chargeback",
      labelMaturedAt: new Date("2025-04-24T18:05:00.000Z"),
      riskScore: 78,
      riskEngineVersion: "risk-engine-sim@1",
      riskScoreAsOf: new Date("2025-02-01T18:30:00.000Z"),
      ...overrides,
    },
  };
}

function progress(overrides: Partial<IngestProgress> = {}): IngestProgress {
  return {
    processedCount: 1,
    lastProcessedEventAt: new Date("2025-01-15T12:00:00.000Z"),
    lastEventId: "event-a",
    ...overrides,
  };
}

/** Settings with a URL set: the store is "configured" and uses the fake executor. */
const SETTINGS = {
  url: "http://127.0.0.1:8123",
  database: "spendlab",
  username: undefined,
  password: undefined,
};

function store() {
  const fake = createFakeClickHouse();
  return {
    fake,
    store: createClickHouseFeatureStore({
      settings: SETTINGS,
      executor: fake.executor,
      insertChunkSize: 2,
    }),
  };
}

describe("createClickHouseFeatureStore", () => {
  it("appends the recomputed rows, not the no-history placeholder", async () => {
    const { fake, store: featureStore } = store();

    await featureStore.applyBatch(
      [buildFeatureRow(event("txn_a", "2025-02-01T10:00:00.000Z"))],
      progress(),
    );

    expect(fake.featureRows.size).toBe(1);
    const row = fake.featureRows.get(`${FEATURE_VERSION}|txn_a`);
    expect(row).toMatchObject({
      transaction_id: "txn_a",
      feature_version: FEATURE_VERSION,
      amount_cents: 4_200,
      // The pipeline recomputed the history-dependent columns from the store.
      employee_daily_spend_cents: 4_200,
      employee_monthly_spend_cents: 4_200,
      employee_txn_count_24h: 0,
      is_new_merchant: true,
      hour_of_day: 10,
      // The event's label and risk-engine fields, verbatim.
      risk_outcome: "bad",
      risk_type: "velocity",
      outcome_source: "chargeback",
      label_matured_at: "2025-04-24 18:05:00.000",
      risk_score: 78,
    });
  });

  it("recomputes the spend aggregates in reference order across batches", async () => {
    const { fake, store: featureStore } = store();

    await featureStore.applyBatch(
      [buildFeatureRow(event("txn_b", "2025-02-01T12:00:00.000Z", { amountCents: 6_000 }))],
      progress(),
    );
    await featureStore.applyBatch(
      [buildFeatureRow(event("txn_a", "2025-02-01T10:00:00.000Z", { amountCents: 4_000 }))],
      progress({ processedCount: 1, lastEventId: "event-b2" }),
    );

    expect(fake.featureRows.size).toBe(2);
    expect(fake.featureRows.get(`${FEATURE_VERSION}|txn_a`)).toMatchObject({
      employee_daily_spend_cents: 4_000,
      employee_txn_count_24h: 0,
    });
    expect(fake.featureRows.get(`${FEATURE_VERSION}|txn_b`)).toMatchObject({
      employee_daily_spend_cents: 10_000,
      employee_txn_count_24h: 1,
      employee_monthly_spend_cents: 10_000,
      is_new_merchant: false,
    });
  });

  it("does not re-append a persisted row whose payload and features did not change", async () => {
    const { fake, store: featureStore } = store();

    // Different months, far apart: txn_a's aggregates cannot move when txn_b
    // lands, so only the new batch row is appended.
    await featureStore.applyBatch(
      [buildFeatureRow(event("txn_a", "2025-02-01T10:00:00.000Z"))],
      progress(),
    );
    const insertsAfterFirst = fake.inserts.length;

    await featureStore.applyBatch(
      [buildFeatureRow(event("txn_b", "2025-04-01T10:00:00.000Z"))],
      progress({ processedCount: 1, lastEventId: "event-b" }),
    );

    const secondBatchRows = fake.inserts
      .slice(insertsAfterFirst)
      .filter((insert) => insert.table.endsWith("policy_feature_rows"))
      .flatMap((insert) => insert.rows.map((row) => row.transaction_id));
    expect(secondBatchRows).toEqual(["txn_b"]);
    expect(fake.featureRows.size).toBe(2);
  });

  it("collapses a redelivery: the same transaction stays one logical row", async () => {
    const { fake, store: featureStore } = store();
    const delivered = buildFeatureRow(event("txn_dup", "2025-02-03T18:05:00.000Z", { amountCents: 18_500 }));

    await featureStore.applyBatch([delivered, delivered], progress({ processedCount: 2 }));
    expect(fake.featureRows.size).toBe(1);
    // The applied-event counter counts both deliveries, like the Postgres store.
    expect(fake.ingestState?.processed_event_count).toBe(2);

    await featureStore.applyBatch([delivered], progress({ processedCount: 1, lastEventId: "event-3" }));
    expect(fake.featureRows.size).toBe(1);
    expect(fake.ingestState?.processed_event_count).toBe(3);
    expect(fake.featureRows.get(`${FEATURE_VERSION}|txn_dup`)).toMatchObject({
      amount_cents: 18_500,
      employee_daily_spend_cents: 18_500,
    });
  });

  it("keeps the watermark monotonic and names the event that carried it", async () => {
    const { fake, store: featureStore } = store();

    await featureStore.applyBatch(
      [buildFeatureRow(event("txn_new", "2025-06-01T00:00:00.000Z"))],
      progress({
        processedCount: 1,
        lastProcessedEventAt: new Date("2025-01-15T12:00:05.000Z"),
        lastEventId: "event-new",
      }),
    );
    await featureStore.applyBatch(
      [buildFeatureRow(event("txn_late", "2025-01-02T00:00:00.000Z"))],
      progress({
        processedCount: 1,
        lastProcessedEventAt: new Date("2025-01-15T12:00:01.000Z"),
        lastEventId: "event-late",
      }),
    );

    expect(fake.ingestState).toMatchObject({
      last_processed_event_at: "2025-01-15 12:00:05.000",
      processed_event_count: 2,
      last_event_id: "event-new",
    });
  });

  it("chunks a large append and writes the watermark last", async () => {
    const { fake, store: featureStore } = store();
    const rows = Array.from({ length: 5 }, (_, index) =>
      buildFeatureRow(event(`txn_${index}`, `2025-03-0${index + 1}T10:00:00.000Z`)),
    );

    await featureStore.applyBatch(rows, progress({ processedCount: 5 }));

    const inserts = fake.inserts.filter((insert) => insert.table.endsWith("policy_feature_rows"));
    expect(inserts.map((insert) => insert.rows.length)).toEqual([2, 2, 1]);
    // The watermark is the final insert of the batch.
    expect(fake.inserts.at(-1)?.table).toContain("ingest_state");
    expect(fake.featureRows.size).toBe(5);
  });

  it("does nothing for an empty batch", async () => {
    const { fake, store: featureStore } = store();

    await featureStore.applyBatch([], progress());

    expect(fake.inserts).toHaveLength(0);
    expect(fake.ingestState).toBeUndefined();
  });

  it("reports the store configured from the settings and reports its env var", () => {
    const { store: featureStore } = store();
    expect(featureStore.configured).toBe(true);
    expect(featureStore.envVar).toBe("CLICKHOUSE_URL");

    const unconfigured = createClickHouseFeatureStore({
      settings: { url: undefined, database: "spendlab", username: undefined, password: undefined },
    });
    expect(unconfigured.configured).toBe(false);
  });

  it("uses the documented label date constant for the dataset contract", () => {
    // A guard against a silent change to the shared dataset identity.
    expect(DEFAULT_LABEL_AS_OF.toISOString()).toBe("2026-02-28T23:59:59.999Z");
  });
});
