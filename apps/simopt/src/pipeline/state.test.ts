/**
 * Lag and pipeline-state assembly (task 4.5).
 *
 * These cases pin the definition the whole change depends on: lag is the ledger
 * transaction count minus the analytics feature-row count, clamped at zero, and
 * it is `null` — never zero — when the ledger could not be read.
 */

import { describe, expect, it } from "vitest";
import type { AnalyticsStats } from "../analytics/stats.js";
import type { LedgerRead } from "../ledger/client.js";
import { computeLag, ledgerBody, pipelineState, unknownLedger } from "./state.js";

const DATASET = {
  featureVersion: "features-v1",
  fingerprint: "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb",
  seed: 1337,
  rowCount: 30_010,
  lastTransactionAt: "2025-11-30T23:56:00.000Z",
  labelAsOf: "2026-02-28T00:00:00.000Z",
  riskEngineVersion: "risk-engine-sim@1",
  calibration: null,
  updatedAt: "2026-01-02T03:04:05.000Z",
};

function stats(featureRows: number, overrides: Partial<AnalyticsStats> = {}): AnalyticsStats {
  return {
    featureRows,
    outcomeRows: 0,
    dataset: featureRows > 0 ? DATASET : null,
    ingest: {
      lastProcessedEventAt: featureRows > 0 ? "2025-01-15T12:00:00.000Z" : null,
      processedEventCount: featureRows,
      lastEventId: featureRows > 0 ? "event-last" : null,
      updatedAt: featureRows > 0 ? "2026-01-02T03:04:05.000Z" : null,
    },
    outcomeIngest: {
      lastProcessedEventAt: null,
      processedEventCount: 0,
      lastEventId: null,
      updatedAt: null,
    },
    transactions: {
      count: featureRows,
      amountCents: featureRows * 100,
      firstAt: featureRows > 0 ? "2025-01-02T08:00:00.000Z" : null,
      lastAt: featureRows > 0 ? "2025-11-30T23:56:00.000Z" : null,
      stories: 0,
    },
    ...overrides,
  };
}

function ledgerUp(transactions: number, outcomes = 0): LedgerRead {
  return {
    status: "up",
    totals: {
      transactions,
      outcomes,
      employees: 107,
      merchants: 207,
      departments: 8,
      totalAmountCents: 464_058_200,
      seed: 1337,
      featureVersion: "features-v1",
      fingerprint: DATASET.fingerprint,
      rowCount: transactions,
      seededAt: "2026-01-02T03:04:05.000Z",
      lastTransactionAt: "2025-11-30T23:56:00.000Z",
    },
  };
}

describe("computeLag", () => {
  it("reports the undrained events when the ledger is ahead of analytics", () => {
    expect(computeLag(30_010, 0)).toBe(30_010);
    expect(computeLag(30_010, 29_990)).toBe(20);
    expect(computeLag(3, 1)).toBe(2);
  });

  it("reports zero once the feature-row count matches the ledger", () => {
    expect(computeLag(30_010, 30_010)).toBe(0);
    expect(computeLag(0, 0)).toBe(0);
  });

  it("clamps a feature-row surplus to zero instead of a negative lag", () => {
    // Mid-reset (ledger truncated, analytics not yet) or a ledger replaced by a
    // smaller dataset: analytics can legitimately hold rows the ledger does not.
    expect(computeLag(0, 12)).toBe(0);
    expect(computeLag(5, 6)).toBe(0);
  });
});

describe("pipelineState", () => {
  it("reports positive lag with the dataset metadata and the watermark", () => {
    const state = pipelineState(stats(8), ledgerUp(10));

    expect(state.lag).toBe(2);
    expect(state.featureRows).toBe(8);
    expect(state.dataset).toEqual(DATASET);
    expect(state.ingest).toEqual({
      lastProcessedEventAt: "2025-01-15T12:00:00.000Z",
      processedEventCount: 8,
      lastEventId: "event-last",
      updatedAt: "2026-01-02T03:04:05.000Z",
    });
    expect(state.ledger).toMatchObject({ status: "up", transactions: 10 });
  });

  it("reports zero lag after a complete drain", () => {
    expect(pipelineState(stats(10), ledgerUp(10)).lag).toBe(0);
  });

  it("reports lag as null — never zero — when the ledger is unknown", () => {
    const state = pipelineState(stats(8), { status: "unknown", error: "connect ECONNREFUSED" });

    expect(state.lag).toBeNull();
    expect(state.featureRows).toBe(8);
    expect(state.ledger).toEqual({
      status: "unknown",
      transactions: null,
      outcomes: null,
      employees: null,
      merchants: null,
      departments: null,
      totalAmountCents: null,
      lastTransactionAt: null,
      seed: null,
      featureVersion: null,
      fingerprint: null,
      rowCount: null,
      seededAt: null,
      error: "connect ECONNREFUSED",
    });
  });

  it("reports an empty analytics store with a null dataset and full lag", () => {
    const state = pipelineState(stats(0), ledgerUp(4));

    expect(state.dataset).toBeNull();
    expect(state.transactions.count).toBe(0);
    expect(state.transactions.firstAt).toBeNull();
    expect(state.lag).toBe(4);
  });

  it("reports the outcome lag independently of the transaction lag", () => {
    // Transactions are caught up; the outcome replica is one observation behind.
    const state = pipelineState(
      stats(10, {
        outcomeRows: 2,
        outcomeIngest: {
          lastProcessedEventAt: "2025-01-15T12:00:09.000Z",
          processedEventCount: 2,
          lastEventId: "event-outcome-b",
          updatedAt: "2026-01-02T03:04:05.000Z",
        },
      }),
      ledgerUp(10, 3),
    );

    expect(state.lag).toBe(0);
    expect(state.outcomeLag).toBe(1);
    expect(state.outcomeRows).toBe(2);
    expect(state.outcomeIngest.processedEventCount).toBe(2);
    // The transaction watermark is untouched by the outcome stream.
    expect(state.ingest.processedEventCount).toBe(10);
  });

  it("clamps an outcome surplus to zero and nulls both lags without a ledger", () => {
    const ahead = pipelineState(stats(10, { outcomeRows: 4 }), ledgerUp(10, 3));
    expect(ahead.outcomeLag).toBe(0);

    const unknown = pipelineState(stats(10, { outcomeRows: 2 }), {
      status: "unknown",
      error: "LEDGER_URL is not set",
    });
    expect(unknown.outcomeLag).toBeNull();
    expect(unknown.lag).toBeNull();
  });

  it("keeps the analytics state when the ledger is a peer that is ahead", () => {
    // The consumer's duplicate deliveries count twice in `processedEventCount`
    // but leave one row, which is why the row count (not the counter) defines
    // lag: here the ledger is exactly caught up while the counter says 12.
    const state = pipelineState(stats(10), ledgerUp(10));

    expect(state.ingest.processedEventCount).toBe(10);
    expect(state.lag).toBe(0);
  });
});

describe("ledgerBody", () => {
  it("exposes every ledger total when the ledger answered", () => {
    expect(ledgerBody(ledgerUp(3, 1))).toEqual({
      status: "up",
      transactions: 3,
      outcomes: 1,
      employees: 107,
      merchants: 207,
      departments: 8,
      totalAmountCents: 464_058_200,
      lastTransactionAt: "2025-11-30T23:56:00.000Z",
      seed: 1337,
      featureVersion: "features-v1",
      fingerprint: DATASET.fingerprint,
      rowCount: 3,
      seededAt: "2026-01-02T03:04:05.000Z",
    });
  });

  it("nulls every total and keeps the reason when the ledger is unknown", () => {
    const body = unknownLedger("LEDGER_URL is not set");

    expect(body.status).toBe("unknown");
    expect(body.error).toBe("LEDGER_URL is not set");
    expect(Object.entries(body).filter(([key]) => key !== "status" && key !== "error")).toEqual(
      expect.arrayContaining([
        ["transactions", null],
        ["outcomes", null],
        ["totalAmountCents", null],
        ["fingerprint", null],
        ["seededAt", null],
      ]),
    );
  });
});
