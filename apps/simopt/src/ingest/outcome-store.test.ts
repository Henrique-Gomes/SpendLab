/**
 * ClickHouse outcome replica store (`transaction-outcomes` phase 2).
 *
 * The store's contract, exercised against the in-memory double: one batch
 * appends the observations, a duplicate delivery collapses to one logical row
 * under `FINAL`, the independent outcome watermark advances monotonically and
 * counts applied events, and the transaction watermark is never touched.
 */

import { describe, expect, it } from "vitest";
import { createFakeClickHouse } from "../clickhouse/testing.js";
import type { OutcomeRowInput } from "./outcome-event.js";
import { createClickHouseOutcomeStore, selectOutcomeRowsSql } from "./outcome-store.js";
import type { IngestProgress } from "./store.js";

function observation(overrides: Partial<OutcomeRowInput> = {}): OutcomeRowInput {
  return {
    outcomeId: "outcome_1",
    transactionId: "txn_a",
    source: "chargeback",
    outcome: "bad",
    riskType: "velocity",
    observedAt: new Date("2025-04-14T10:32:00.000Z"),
    amountCents: 4_200,
    ...overrides,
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

const SETTINGS = {
  url: "http://127.0.0.1:8123",
  database: "spendlab",
  username: undefined,
  password: undefined,
};

function store(insertChunkSize = 2) {
  const fake = createFakeClickHouse();
  return {
    fake,
    outcomeStore: createClickHouseOutcomeStore({
      settings: SETTINGS,
      executor: fake.executor,
      insertChunkSize,
    }),
  };
}

describe("createClickHouseOutcomeStore", () => {
  it("appends the observation to the replica and writes the independent watermark", async () => {
    const { fake, outcomeStore } = store();

    await outcomeStore.applyOutcomes([observation()], progress());

    expect(fake.outcomeRows.size).toBe(1);
    expect(fake.outcomeRows.get("txn_a|outcome_1")).toMatchObject({
      outcome_id: "outcome_1",
      transaction_id: "txn_a",
      source: "chargeback",
      outcome: "bad",
      risk_type: "velocity",
      observed_at: "2025-04-14 10:32:00.000",
      amount_cents: 4_200,
    });
    expect(fake.outcomeIngestState).toMatchObject({
      last_processed_event_at: "2025-01-15 12:00:00.000",
      processed_event_count: 1,
      last_event_id: "event-a",
    });
    // The transaction watermark is a different table and stays untouched.
    expect(fake.ingestState).toBeUndefined();
  });

  it("keeps a null observed amount null", async () => {
    const { fake, outcomeStore } = store();

    await outcomeStore.applyOutcomes([observation({ amountCents: null })], progress());

    expect(fake.outcomeRows.get("txn_a|outcome_1")?.amount_cents).toBeNull();
  });

  it("collapses a duplicate delivery: the same outcome stays one logical row", async () => {
    const { fake, outcomeStore } = store();
    const delivered = observation();

    await outcomeStore.applyOutcomes([delivered, delivered], progress({ processedCount: 2 }));
    expect(fake.outcomeRows.size).toBe(1);
    expect(fake.outcomeIngestState?.processed_event_count).toBe(2);

    await outcomeStore.applyOutcomes(
      [delivered],
      progress({ processedCount: 1, lastEventId: "event-3" }),
    );
    expect(fake.outcomeRows.size).toBe(1);
    expect(fake.outcomeIngestState?.processed_event_count).toBe(3);
  });

  it("keeps distinct outcome ids of one transaction", async () => {
    const { fake, outcomeStore } = store();

    await outcomeStore.applyOutcomes(
      [
        observation({ outcomeId: "outcome_bad", outcome: "bad" }),
        observation({
          outcomeId: "outcome_clean",
          outcome: "clean",
          source: "manager_override",
          observedAt: new Date("2025-05-01T09:00:00.000Z"),
        }),
      ],
      progress({ processedCount: 2 }),
    );

    expect(fake.outcomeRows.size).toBe(2);
    expect([...fake.outcomeRows.values()].map((row) => row.outcome).sort()).toEqual([
      "bad",
      "clean",
    ]);
  });

  it("keeps the watermark monotonic and names the event that carried it", async () => {
    const { fake, outcomeStore } = store();

    await outcomeStore.applyOutcomes(
      [observation({ outcomeId: "outcome_new" })],
      progress({
        processedCount: 1,
        lastProcessedEventAt: new Date("2025-01-15T12:00:05.000Z"),
        lastEventId: "event-new",
      }),
    );
    await outcomeStore.applyOutcomes(
      [observation({ outcomeId: "outcome_late" })],
      progress({
        processedCount: 1,
        lastProcessedEventAt: new Date("2025-01-15T12:00:01.000Z"),
        lastEventId: "event-late",
      }),
    );

    expect(fake.outcomeIngestState).toMatchObject({
      last_processed_event_at: "2025-01-15 12:00:05.000",
      processed_event_count: 2,
      last_event_id: "event-new",
    });
  });

  it("chunks a large append and writes the watermark last", async () => {
    const { fake, outcomeStore } = store();
    const rows = Array.from({ length: 5 }, (_, index) =>
      observation({ outcomeId: `outcome_${index}` }),
    );

    await outcomeStore.applyOutcomes(rows, progress({ processedCount: 5 }));

    const inserts = fake.inserts.filter((insert) => insert.table.endsWith("transaction_outcomes"));
    expect(inserts.map((insert) => insert.rows.length)).toEqual([2, 2, 1]);
    expect(fake.inserts.at(-1)?.table).toContain("outcome_ingest_state");
    expect(fake.outcomeRows.size).toBe(5);
  });

  it("does nothing for an empty batch", async () => {
    const { fake, outcomeStore } = store();

    await outcomeStore.applyOutcomes([], progress());

    expect(fake.inserts).toHaveLength(0);
    expect(fake.outcomeIngestState).toBeUndefined();
  });

  it("reports the store configured from the settings and reports its env var", () => {
    const { outcomeStore } = store();
    expect(outcomeStore.configured).toBe(true);
    expect(outcomeStore.envVar).toBe("CLICKHOUSE_URL");

    const unconfigured = createClickHouseOutcomeStore({
      settings: { url: undefined, database: "spendlab", username: undefined, password: undefined },
    });
    expect(unconfigured.configured).toBe(false);
  });

  it("reads the replica with FINAL and never selects the store-managed column", () => {
    const sql = selectOutcomeRowsSql("spendlab");

    expect(sql).toContain("FROM spendlab.transaction_outcomes FINAL");
    expect(sql).toContain("outcome_id");
    expect(sql).not.toContain("received_at");
  });
});
