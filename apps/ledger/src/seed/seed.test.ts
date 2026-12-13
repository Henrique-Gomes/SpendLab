import { describe, expect, it } from "vitest";
import type { IngestBatch, IngestTransaction } from "../transactions/contract.js";
import type { IngestResult, IngestService } from "../transactions/service.js";
import type { AppendableOutcome, TransactionOutcomeRecord } from "../outcomes/contract.js";
import {
  EXPECTED_AUDIT_FINDINGS,
  EXPECTED_BAD_LABELS,
  EXPECTED_CHARGEBACKS,
  EXPECTED_CLEAN_LABELS,
  EXPECTED_MANAGER_OVERRIDES,
  EXPECTED_OUTCOME_OBSERVATIONS,
  EXPECTED_TOTAL_AMOUNT_CENTS,
  EXPECTED_TRANSACTIONS,
  REFERENCE_FINGERPRINT,
} from "./dataset.js";
import {
  SEED_BATCH_SIZE,
  SEED_OUTCOME_BATCH_SIZE,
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
  outcomes: {
    appendMany(observations: readonly AppendableOutcome[]): Promise<{
      created: TransactionOutcomeRecord[];
      missing: string[];
      published: { enqueued: number; failed: number; errors: string[] };
    }>;
  };
  meta: LedgerMetaStore;
  /** Committed rows, keyed by id, exactly like the ledger table. */
  rows: Map<string, IngestTransaction>;
  /** Committed observations, in append order, exactly like the source table. */
  outcomeRows: TransactionOutcomeRecord[];
  /** Batch sizes and the first id of each batch, in commit order. */
  batches: { size: number; firstId: string | undefined }[];
  /** Observation batch sizes, in append order. */
  outcomeBatches: number[];
  metaWrites: LedgerMetaRecord[];
  /** Number of events the fake queue rejects per batch. */
  publishFailuresPerBatch: number;
  /** Number of outcome events the fake queue rejects per batch. */
  outcomePublishFailuresPerBatch: number;
  /** Hook to corrupt the snapshot for the verification test. */
  mutateSnapshot?: (snapshot: LedgerSnapshot) => LedgerSnapshot;
}

function createFakeLedger(): FakeLedger {
  const rows = new Map<string, IngestTransaction>();
  const outcomeRows: TransactionOutcomeRecord[] = [];
  const batches: { size: number; firstId: string | undefined }[] = [];
  const outcomeBatches: number[] = [];
  const metaWrites: LedgerMetaRecord[] = [];

  const fake: FakeLedger = {
    rows,
    outcomeRows,
    batches,
    outcomeBatches,
    metaWrites,
    publishFailuresPerBatch: 0,
    outcomePublishFailuresPerBatch: 0,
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
    outcomes: {
      async appendMany(observations: readonly AppendableOutcome[]) {
        outcomeBatches.push(observations.length);
        const missing: string[] = [];
        const created: TransactionOutcomeRecord[] = [];
        const storedIds = new Set(outcomeRows.map((row) => row.id));
        for (const observation of observations) {
          if (!rows.has(observation.transactionId)) {
            missing.push(observation.transactionId);
            continue;
          }
          // The source table keys observations by id, so a stored id is
          // skipped instead of appended twice.
          if (storedIds.has(observation.id)) {
            continue;
          }
          const record: TransactionOutcomeRecord = {
            ...observation,
            createdAt: new Date("2026-01-02T03:04:05.000Z"),
          };
          storedIds.add(record.id);
          outcomeRows.push(record);
          created.push(record);
        }
        const failed = Math.min(fake.outcomePublishFailuresPerBatch, created.length);
        return {
          created,
          missing,
          published: {
            enqueued: created.length - failed,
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

      const result = await seedLedger({
        ingest: ledger.ingest,
        outcomes: ledger.outcomes,
        meta: ledger.meta,
      });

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

      // The committed rows carry the report-only risk-engine fields the event
      // payload needs, no outcome labels, and nothing analytics-only.
      const committed = [...ledger.rows.values()];
      expect(committed.every((row) => Number.isInteger(row.riskScore ?? Number.NaN))).toBe(true);
      expect(committed.every((row) => row.riskEngineVersion === "risk-engine-sim@1")).toBe(true);
      for (const key of [
        "riskOutcome",
        "riskType",
        "outcomeSource",
        "labelMaturedAt",
        "expectedAction",
        "amountZscore",
        "employeeTxnCount24h",
        "featureVersion",
      ]) {
        expect(Object.keys(committed[0] ?? {})).not.toContain(key);
      }
    },
    TIMEOUT_MS,
  );

  it(
    "appends the deterministic outcome observations through the feedback path",
    async () => {
      const ledger = createFakeLedger();

      const result = await seedLedger({
        ingest: ledger.ingest,
        outcomes: ledger.outcomes,
        meta: ledger.meta,
      });

      expect(result.outcomes).toBe(EXPECTED_OUTCOME_OBSERVATIONS);
      expect(result.outcomeEventsPublished).toBe(EXPECTED_OUTCOME_OBSERVATIONS);
      expect(result.outcomeEventsFailed).toBe(0);
      expect(result.outcomeBatches).toBe(
        Math.ceil(EXPECTED_OUTCOME_OBSERVATIONS / SEED_OUTCOME_BATCH_SIZE),
      );
      expect(ledger.outcomeRows).toHaveLength(EXPECTED_OUTCOME_OBSERVATIONS);

      // Deterministic ids and the reference source mix: chargebacks and audit
      // findings for risky rows, manager overrides for the allow rows the
      // baseline reviews or denies.
      const bySource = new Map<string, number>();
      for (const row of ledger.outcomeRows) {
        bySource.set(row.source, (bySource.get(row.source) ?? 0) + 1);
      }
      expect(bySource.get("chargeback")).toBe(EXPECTED_CHARGEBACKS);
      expect(bySource.get("audit_finding")).toBe(EXPECTED_AUDIT_FINDINGS);
      expect(bySource.get("manager_override")).toBe(EXPECTED_MANAGER_OVERRIDES);
      expect(ledger.outcomeRows[0]?.id).toMatch(/^oe_txn_/);
      expect(new Set(ledger.outcomeRows.map((row) => row.id)).size).toBe(
        EXPECTED_OUTCOME_OBSERVATIONS,
      );

      // The reference bad/clean distribution the demo numbers depend on.
      expect(result.labelDistribution).toEqual({
        bad: EXPECTED_BAD_LABELS,
        clean: EXPECTED_CLEAN_LABELS,
        unknown: 0,
      });

      // A second seed appends nothing: the deterministic observation ids are
      // already stored, so the store skips them and no event is republished.
      // This is what makes restarting the Compose init against an existing
      // ledger volume a no-op.
      const second = await seedLedger({
        ingest: ledger.ingest,
        outcomes: ledger.outcomes,
        meta: ledger.meta,
      });
      expect(ledger.outcomeRows).toHaveLength(EXPECTED_OUTCOME_OBSERVATIONS);
      expect(second.outcomes).toBe(0);
      expect(second.outcomeEventsPublished).toBe(0);
      expect(second.outcomeEventsFailed).toBe(0);
    },
    TIMEOUT_MS,
  );

  it(
    "is idempotent against an already-seeded ledger and reports the duplicates",
    async () => {
      const ledger = createFakeLedger();
      const deps = { ingest: ledger.ingest, outcomes: ledger.outcomes, meta: ledger.meta };
      const first = await seedLedger(deps);
      expect(first.accepted).toBe(EXPECTED_TRANSACTIONS);

      const second = await seedLedger(deps);

      expect(second.accepted).toBe(0);
      expect(second.rejected).toBe(EXPECTED_TRANSACTIONS);
      expect(second.eventsPublished).toBe(0);
      expect(ledger.rows.size).toBe(EXPECTED_TRANSACTIONS);
      expect(second.outcomes).toBe(0);
      expect(second.outcomeEventsPublished).toBe(0);
      expect(ledger.outcomeRows).toHaveLength(EXPECTED_OUTCOME_OBSERVATIONS);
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

      const result = await seedLedger({
        ingest: ledger.ingest,
        outcomes: ledger.outcomes,
        meta: ledger.meta,
      });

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

      const deps = { ingest: ledger.ingest, outcomes: ledger.outcomes, meta: ledger.meta };
      await expect(seedLedger(deps)).rejects.toThrow(SeedVerificationError);
      await expect(seedLedger(deps)).rejects.toThrow(/does not match the reference/);
    },
    TIMEOUT_MS,
  );

  it(
    "keeps the committed observations when their events cannot be published",
    async () => {
      const ledger = createFakeLedger();
      ledger.outcomePublishFailuresPerBatch = 50;

      const result = await seedLedger({
        ingest: ledger.ingest,
        outcomes: ledger.outcomes,
        meta: ledger.meta,
      });

      expect(result.outcomes).toBe(EXPECTED_OUTCOME_OBSERVATIONS);
      // 11 batches of 2,000 observations lose 50 events each (the last has 472).
      expect(result.outcomeEventsFailed).toBe(50 * result.outcomeBatches);
      expect(result.outcomeEventsPublished).toBe(
        EXPECTED_OUTCOME_OBSERVATIONS - result.outcomeEventsFailed,
      );
      expect(ledger.outcomeRows).toHaveLength(EXPECTED_OUTCOME_OBSERVATIONS);
    },
    TIMEOUT_MS,
  );

  it("fails when an observation names a transaction the ledger does not hold", async () => {
    const ledger = createFakeLedger();
    const deps = {
      ...ledger,
      ingest: {
        ...ledger.ingest,
        // Commit nothing, so every observation of the first batch is orphaned.
        async ingest(batch: IngestBatch): Promise<IngestResult> {
          return {
            accepted: 0,
            rejected: 0,
            transactions: [],
            published: { enqueued: batch.transactions.length, failed: 0, errors: [] },
          };
        },
      },
    };

    await expect(seedLedger(deps)).rejects.toThrow(/does not hold/);
  });

  it("rejects an invalid batch size", async () => {
    const ledger = createFakeLedger();
    await expect(
      seedLedger({
        ingest: ledger.ingest,
        outcomes: ledger.outcomes,
        meta: ledger.meta,
        batchSize: 0,
      }),
    ).rejects.toThrow(/positive integer/);
    await expect(
      seedLedger({
        ingest: ledger.ingest,
        outcomes: ledger.outcomes,
        meta: ledger.meta,
        outcomeBatchSize: 0,
      }),
    ).rejects.toThrow(/outcomeBatchSize must be a positive integer/);
  });
});
