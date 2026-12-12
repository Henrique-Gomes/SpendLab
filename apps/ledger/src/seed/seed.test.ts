import { describe, expect, it } from "vitest";
import type { IngestBatch, IngestTransaction } from "../transactions/contract.js";
import type { IngestResult, IngestService } from "../transactions/service.js";
import {
  EXPECTED_TOTAL_AMOUNT_CENTS,
  EXPECTED_TRANSACTIONS,
  REFERENCE_FINGERPRINT,
} from "./dataset.js";
import {
  SEED_BATCH_SIZE,
  SeedVerificationError,
  seedLedger,
  type LedgerMetaRecord,
  type LedgerMetaStore,
  type LedgerSnapshot,
} from "./seed.js";

/** Generous budget: every case builds the full 30,010-row reference dataset. */
const TIMEOUT_MS = 120_000;

interface FakeLedger {
  ingest: IngestService;
  meta: LedgerMetaStore;
  /** Committed rows, keyed by id, exactly like the ledger table. */
  rows: Map<string, IngestTransaction>;
  /** Batch sizes and the first id of each batch, in commit order. */
  batches: { size: number; firstId: string | undefined }[];
  metaWrites: LedgerMetaRecord[];
  /** Number of events the fake queue rejects per batch. */
  publishFailuresPerBatch: number;
  /** Hook to corrupt the snapshot for the verification test. */
  mutateSnapshot?: (snapshot: LedgerSnapshot) => LedgerSnapshot;
}

function createFakeLedger(): FakeLedger {
  const rows = new Map<string, IngestTransaction>();
  const batches: { size: number; firstId: string | undefined }[] = [];
  const metaWrites: LedgerMetaRecord[] = [];

  const fake: FakeLedger = {
    rows,
    batches,
    metaWrites,
    publishFailuresPerBatch: 0,
    ingest: {
      async ingest(batch: IngestBatch): Promise<IngestResult> {
        const accepted: IngestTransaction[] = [];
        let rejected = 0;
        for (const transaction of batch.transactions) {
          if (rows.has(transaction.id)) {
            rejected += 1;
            continue;
          }
          rows.set(transaction.id, transaction);
          accepted.push(transaction);
        }
        batches.push({ size: batch.transactions.length, firstId: batch.transactions[0]?.id });

        const failed = Math.min(fake.publishFailuresPerBatch, accepted.length);
        return {
          accepted: accepted.length,
          rejected,
          transactions: accepted,
          published: {
            enqueued: accepted.length - failed,
            failed,
            errors: failed > 0 ? ["queue unavailable"] : [],
          },
        };
      },
    },
    meta: {
      async snapshot(): Promise<LedgerSnapshot> {
        const sorted = [...rows.values()].sort(
          (a, b) =>
            a.occurredAt.getTime() - b.occurredAt.getTime() || a.id.localeCompare(b.id),
        );
        const snapshot: LedgerSnapshot = {
          rowCount: sorted.length,
          totalAmountCents: sorted.reduce((sum, row) => sum + row.amountCents, 0),
          firstTransactionId: sorted[0]?.id ?? null,
          lastTransactionId: sorted[sorted.length - 1]?.id ?? null,
          lastTransactionAt: sorted[sorted.length - 1]?.occurredAt ?? null,
        };
        return fake.mutateSnapshot === undefined ? snapshot : fake.mutateSnapshot(snapshot);
      },
      async write(record: LedgerMetaRecord): Promise<void> {
        metaWrites.push(record);
      },
      async read(): Promise<LedgerMetaRecord | null> {
        return metaWrites[metaWrites.length - 1] ?? null;
      },
      async close(): Promise<void> {},
    },
  };

  return fake;
}

describe("deterministic ledger seed loader", () => {
  it(
    "loads every transaction through the ingest path and stores the reference fingerprint",
    async () => {
      const ledger = createFakeLedger();

      const result = await seedLedger({ ingest: ledger.ingest, meta: ledger.meta });

      expect(result.seed).toBe(1337);
      expect(result.featureVersion).toBe("features-v1");
      expect(result.generatedTransactions).toBe(EXPECTED_TRANSACTIONS);
      expect(result.batches).toBe(Math.ceil(EXPECTED_TRANSACTIONS / SEED_BATCH_SIZE));
      expect(result.rejected).toBe(0);
      expect(result.accepted).toBe(EXPECTED_TRANSACTIONS);

      // One committed row, one published event: no duplicates, no analytics writes.
      expect(ledger.rows.size).toBe(EXPECTED_TRANSACTIONS);
      expect(ledger.batches.reduce((sum, batch) => sum + batch.size, 0)).toBe(
        EXPECTED_TRANSACTIONS,
      );
      expect(result.eventsPublished).toBe(EXPECTED_TRANSACTIONS);
      expect(result.eventsFailed).toBe(0);

      // The fingerprint is computed from the committed rows, not from the generator.
      expect(result.fingerprint).toBe(REFERENCE_FINGERPRINT);
      expect(result.fingerprintVerified).toBe(true);
      expect(result.transactions).toBe(EXPECTED_TRANSACTIONS);
      expect(result.totalAmountCents).toBe(EXPECTED_TOTAL_AMOUNT_CENTS);
      expect(result.lastTransactionAt).toBe("2025-11-30T23:56:00.000Z");

      // LedgerMeta is written once with the seed identity and the same fingerprint.
      expect(ledger.metaWrites).toHaveLength(1);
      expect(ledger.metaWrites[0]).toMatchObject({
        seed: 1337,
        featureVersion: "features-v1",
        fingerprint: REFERENCE_FINGERPRINT,
        rowCount: EXPECTED_TRANSACTIONS,
      });
      expect(ledger.metaWrites[0]?.lastTransactionAt?.toISOString()).toBe(
        "2025-11-30T23:56:00.000Z",
      );

      // Commits follow occurred-time order, starting at the first row of the window.
      expect(ledger.batches[0]?.firstId).toBe("txn_011923");

      // The committed rows carry the labels the event payload needs, and nothing
      // analytics-only ever reaches the ledger.
      const committed = [...ledger.rows.values()];
      expect(committed.every((row) => row.riskOutcome === "bad" || row.riskOutcome === "clean")).toBe(
        true,
      );
      expect(committed.every((row) => Number.isInteger(row.riskScore ?? Number.NaN))).toBe(true);
      expect(committed.every((row) => row.labelMaturedAt instanceof Date)).toBe(true);
      expect(committed.every((row) => row.riskEngineVersion === "risk-engine-sim@1")).toBe(true);
      for (const key of ["expectedAction", "amountZscore", "employeeTxnCount24h", "featureVersion"]) {
        expect(Object.keys(committed[0] ?? {})).not.toContain(key);
      }
    },
    TIMEOUT_MS,
  );

  it(
    "is idempotent against an already-seeded ledger and reports the duplicates",
    async () => {
      const ledger = createFakeLedger();
      const first = await seedLedger({ ingest: ledger.ingest, meta: ledger.meta });
      expect(first.accepted).toBe(EXPECTED_TRANSACTIONS);

      const second = await seedLedger({ ingest: ledger.ingest, meta: ledger.meta });

      expect(second.accepted).toBe(0);
      expect(second.rejected).toBe(EXPECTED_TRANSACTIONS);
      expect(second.eventsPublished).toBe(0);
      expect(ledger.rows.size).toBe(EXPECTED_TRANSACTIONS);
      expect(second.fingerprint).toBe(REFERENCE_FINGERPRINT);
      expect(ledger.metaWrites).toHaveLength(2);
      expect(ledger.metaWrites[1]?.fingerprint).toBe(REFERENCE_FINGERPRINT);
    },
    TIMEOUT_MS,
  );

  it(
    "keeps the commit when publishing fails and reports the loss",
    async () => {
      const ledger = createFakeLedger();
      ledger.publishFailuresPerBatch = 100;

      const result = await seedLedger({ ingest: ledger.ingest, meta: ledger.meta });

      expect(result.accepted).toBe(EXPECTED_TRANSACTIONS);
      // 15 full batches of 2,000 lose 100 events each; the last batch has only 10 rows.
      expect(result.eventsFailed).toBe(100 * (result.batches - 1) + 10);
      expect(result.eventsFailed).toBe(1_510);
      expect(result.eventsPublished).toBe(EXPECTED_TRANSACTIONS - result.eventsFailed);
      expect(result.fingerprint).toBe(REFERENCE_FINGERPRINT);
      expect(ledger.rows.size).toBe(EXPECTED_TRANSACTIONS);
    },
    TIMEOUT_MS,
  );

  it(
    "fails loudly when the ledger does not hold the reference dataset",
    async () => {
      const ledger = createFakeLedger();
      ledger.mutateSnapshot = (snapshot) => ({
        ...snapshot,
        totalAmountCents: snapshot.totalAmountCents - 100,
      });

      await expect(seedLedger({ ingest: ledger.ingest, meta: ledger.meta })).rejects.toThrow(
        SeedVerificationError,
      );
      await expect(seedLedger({ ingest: ledger.ingest, meta: ledger.meta })).rejects.toThrow(
        /does not match the reference/,
      );
    },
    TIMEOUT_MS,
  );

  it("rejects an invalid batch size", async () => {
    const ledger = createFakeLedger();
    await expect(
      seedLedger({ ingest: ledger.ingest, meta: ledger.meta, batchSize: 0 }),
    ).rejects.toThrow(/positive integer/);
  });
});
