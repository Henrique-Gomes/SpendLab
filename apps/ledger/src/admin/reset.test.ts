import { describe, expect, it } from "vitest";
import type { LedgerTotals } from "../ledger-store.js";
import type { SeedLedgerResult } from "../seed/seed.js";
import {
  ResetError,
  createResetService,
  type ResetSummary,
  type ResetService,
} from "./reset.js";

const FINGERPRINT = "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb";

function totals(overrides: Partial<LedgerTotals> = {}): LedgerTotals {
  return {
    transactions: 30_010,
    outcomes: 20_472,
    employees: 107,
    merchants: 207,
    departments: 8,
    totalAmountCents: 464_058_200,
    seed: 1337,
    featureVersion: "features-v1",
    fingerprint: FINGERPRINT,
    rowCount: 30_010,
    seededAt: new Date("2026-01-02T03:04:05.000Z"),
    lastTransactionAt: new Date("2025-11-30T23:56:00.000Z"),
    ...overrides,
  };
}

function seedResult(overrides: Partial<SeedLedgerResult> = {}): SeedLedgerResult {
  return {
    seed: 1337,
    featureVersion: "features-v1",
    fingerprint: FINGERPRINT,
    fingerprintVerified: true,
    transactions: 30_010,
    totalAmountCents: 464_058_200,
    firstTransactionId: "txn_011923",
    lastTransactionId: "txn_026200",
    lastTransactionAt: "2025-11-30T23:56:00.000Z",
    generatedTransactions: 30_010,
    employees: 107,
    merchants: 207,
    departments: 8,
    categories: 9,
    storyTransactions: 10,
    supportTransactions: 8,
    batches: 16,
    accepted: 30_010,
    rejected: 0,
    eventsPublished: 30_010,
    eventsFailed: 0,
    outcomes: 20_472,
    outcomeBatches: 11,
    outcomeEventsPublished: 20_472,
    outcomeEventsFailed: 0,
    labelDistribution: { bad: 5_400, clean: 24_610, unknown: 0 },
    ...overrides,
  };
}

interface FakeReset {
  service: ResetService;
  calls: string[];
}

interface FakeResetOptions {
  truncateError?: Error;
  purgeError?: Error;
  seedError?: Error;
  totalsError?: Error;
  seed?: SeedLedgerResult;
  totals?: LedgerTotals;
  purged?: number;
  outcomesPurged?: number;
}

function fakeReset(options: FakeResetOptions = {}): FakeReset {
  const calls: string[] = [];
  const service = createResetService({
    ledger: {
      async truncate() {
        calls.push("truncate");
        if (options.truncateError) throw options.truncateError;
      },
      async totals() {
        calls.push("totals");
        if (options.totalsError) throw options.totalsError;
        return options.totals ?? totals();
      },
    },
    queue: {
      async purge() {
        calls.push("purge");
        if (options.purgeError) throw options.purgeError;
        return {
          transactions: options.purged ?? 30_010,
          outcomes: options.outcomesPurged ?? 20_472,
        };
      },
    },
    async seed() {
      calls.push("seed");
      if (options.seedError) throw options.seedError;
      return options.seed ?? seedResult();
    },
    // Deterministic clock: the summary reports 1,500 ms of work.
    now: (() => {
      let tick = 0;
      return () => (tick += 1_500);
    })(),
  });
  return { service, calls };
}

describe("reset service", () => {
  it("truncates, purges, reseeds, and reads the totals back in that order", async () => {
    const { service, calls } = fakeReset();

    const summary: ResetSummary = await service.reset();

    expect(calls).toEqual(["truncate", "purge", "seed", "totals"]);
    expect(summary).toEqual({
      ok: true,
      dataset: {
        seed: 1337,
        featureVersion: "features-v1",
        fingerprint: FINGERPRINT,
        transactions: 30_010,
        outcomes: 20_472,
        employees: 107,
        merchants: 207,
        departments: 8,
        totalAmountCents: 464_058_200,
        seededAt: "2026-01-02T03:04:05.000Z",
        lastTransactionAt: "2025-11-30T23:56:00.000Z",
      },
      events: {
        purged: 30_010,
        outcomesPurged: 20_472,
        published: 30_010,
        failed: 0,
        outcomesPublished: 20_472,
        outcomesFailed: 0,
      },
      durationMs: 1_500,
    });
  });

  it("is idempotent: it always empties before it rewrites what it reports", async () => {
    const { service, calls } = fakeReset({ purged: 0, outcomesPurged: 0 });

    const first = await service.reset();
    const second = await service.reset();

    expect(calls).toEqual(["truncate", "purge", "seed", "totals", "truncate", "purge", "seed", "totals"]);
    expect(second.dataset).toEqual(first.dataset);
    expect(second.events).toEqual({
      purged: 0,
      outcomesPurged: 0,
      published: 30_010,
      failed: 0,
      outcomesPublished: 20_472,
      outcomesFailed: 0,
    });
  });

  it("falls back to the loader's identity when the ledger has no meta row yet", async () => {
    const { service } = fakeReset({
      totals: totals({ seed: null, featureVersion: null, fingerprint: FINGERPRINT, seededAt: null }),
    });

    const summary = await service.reset();

    expect(summary.dataset.seed).toBe(1337);
    expect(summary.dataset.featureVersion).toBe("features-v1");
    expect(summary.dataset.seededAt).toBeNull();
  });

  it("fails before touching the queue when the truncate fails", async () => {
    const { service, calls } = fakeReset({ truncateError: new Error("permission denied") });

    await expect(service.reset()).rejects.toThrow(ResetError);
    await expect(service.reset()).rejects.toThrow(/ledger truncate failed: permission denied/);
    expect(calls).toEqual(["truncate", "truncate"]);
  });

  it("fails when the queue cannot be purged", async () => {
    const { service, calls } = fakeReset({
      purgeError: new Error("QUEUE_DATABASE_URL is not set"),
    });

    await expect(service.reset()).rejects.toThrow(
      /queue purge failed: QUEUE_DATABASE_URL is not set/,
    );
    expect(calls).toEqual(["truncate", "purge"]);
  });

  it("fails when the deterministic seed fails", async () => {
    const { service, calls } = fakeReset({
      seedError: new Error("ledger fingerprint does not match the reference"),
    });

    await expect(service.reset()).rejects.toThrow(
      /deterministic seed failed: ledger fingerprint does not match the reference/,
    );
    expect(calls).toEqual(["truncate", "purge", "seed"]);
  });

  it("fails when the seed had to reject rows, because the ledger was not empty", async () => {
    const { service, calls } = fakeReset({
      seed: seedResult({ accepted: 0, rejected: 30_010, eventsPublished: 0 }),
    });

    await expect(service.reset()).rejects.toThrow(
      /still held 30010 transaction\(s\) after the truncate/,
    );
    expect(calls).toEqual(["truncate", "purge", "seed"]);
  });

  it("fails when the reseeded events were not all published", async () => {
    const { service, calls } = fakeReset({
      seed: seedResult({ eventsPublished: 29_000, eventsFailed: 1_010 }),
    });

    await expect(service.reset()).rejects.toThrow(
      /1010 of 30010 TransactionCreated event\(s\) could not be published/,
    );
    expect(calls).toEqual(["truncate", "purge", "seed"]);
  });

  it("fails when the reseeded outcome events were not all published", async () => {
    const { service, calls } = fakeReset({
      seed: seedResult({ outcomeEventsPublished: 20_000, outcomeEventsFailed: 472 }),
    });

    await expect(service.reset()).rejects.toThrow(
      /472 of 20472 OutcomeObserved event\(s\) could not be published/,
    );
    expect(calls).toEqual(["truncate", "purge", "seed"]);
  });

  it("fails when the ledger does not hold the loader's outcome observations", async () => {
    const { service } = fakeReset({ totals: totals({ outcomes: 5_400 }) });

    await expect(service.reset()).rejects.toThrow(
      /holds 5400 outcome observation\(s\); the loader reported 20472/,
    );
  });

  it("fails when the ledger does not match the loader's fingerprint", async () => {
    const { service } = fakeReset({ totals: totals({ fingerprint: "stale-fingerprint" }) });

    await expect(service.reset()).rejects.toThrow(/does not match the loader/);
  });

  it("fails when the ledger does not match the loader's row count", async () => {
    const { service } = fakeReset({ totals: totals({ transactions: 30_009 }) });

    await expect(service.reset()).rejects.toThrow(/ledger rows=30009/);
  });

  it("fails when the ledger totals cannot be read after the reseed", async () => {
    const { service } = fakeReset({ totalsError: new Error("connection reset") });

    await expect(service.reset()).rejects.toThrow(/ledger totals failed: connection reset/);
  });

  it("propagates a ResetError from a dependency unchanged", async () => {
    const { service } = fakeReset({ seedError: new ResetError("already a reset error") });

    await expect(service.reset()).rejects.toThrow(/^already a reset error$/);
  });
});
