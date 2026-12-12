import { describe, expect, it } from "vitest";
import { pipelinePanel } from "./pipeline";
import type { DataSummaryBody, SimoptHealthBody } from "./services/types";

/**
 * The panel is a pure interpretation of `GET /api/data/summary` (plus simopt's
 * `GET /health` for the queue probe), so these tests build the bodies directly
 * and assert the state, the tone, and the copy an operator reads.
 */

function summary(overrides: Partial<DataSummaryBody> = {}): DataSummaryBody {
  return {
    dataset: null,
    labels: null,
    stories: [],
    policy: null,
    transactions: { count: 0, amountCents: 0, firstAt: null, lastAt: null, stories: 0 },
    featureRows: 0,
    ingest: {
      lastProcessedEventAt: null,
      processedEventCount: 0,
      lastEventId: null,
      updatedAt: null,
    },
    ledger: {
      status: "up",
      transactions: 0,
      employees: 0,
      merchants: 0,
      departments: 0,
      totalAmountCents: 0,
      lastTransactionAt: null,
      seed: null,
      featureVersion: null,
      fingerprint: null,
      rowCount: null,
      seededAt: null,
    },
    lag: 0,
    ...overrides,
  };
}

function health(overrides: Partial<SimoptHealthBody> = {}): SimoptHealthBody {
  return {
    ok: true,
    service: "simopt",
    version: "0.1.0",
    control: "up",
    analytics: "up",
    queue: "up",
    stores: [],
    ...overrides,
  };
}

describe("pipelinePanel", () => {
  it("reports caught up when lag is zero and the counts agree", () => {
    const view = pipelinePanel(
      summary({ ledger: { ...summary().ledger, transactions: 30_010 }, featureRows: 30_010, lag: 0 }),
    );

    expect(view.status).toBe("caught-up");
    expect(view.tone).toBe("emerald");
    expect(view.ledgerTransactions).toBe(30_010);
    expect(view.featureRows).toBe(30_010);
    expect(view.lag).toBe(0);
    expect(view.detail).toContain("Lag is zero");
  });

  it("reports pending ingestion with the lag count", () => {
    const view = pipelinePanel(
      summary({
        ledger: { ...summary().ledger, transactions: 30_010 },
        featureRows: 29_990,
        lag: 20,
        ingest: {
          lastProcessedEventAt: "2026-01-01T00:00:00.000Z",
          processedEventCount: 29_990,
          lastEventId: "evt_1",
          updatedAt: "2026-01-01T00:00:01.000Z",
        },
      }),
    );

    expect(view.status).toBe("pending");
    expect(view.tone).toBe("amber");
    expect(view.lag).toBe(20);
    expect(view.processedEvents).toBe(29_990);
    expect(view.detail).toContain("20 committed transactions");
    expect(view.detail).toContain("analytics is stale");
    expect(view.detail).not.toContain("queue store is down");
  });

  it("marks pending ingestion as stalled when the queue store is down", () => {
    const view = pipelinePanel(
      summary({
        ledger: { ...summary().ledger, transactions: 30_010 },
        featureRows: 0,
        lag: 30_010,
      }),
      health({ queue: "down" }),
    );

    expect(view.status).toBe("pending");
    expect(view.queueStalled).toBe(true);
    expect(view.stores).toEqual({ control: "up", analytics: "up", queue: "down" });
    expect(view.detail).toContain("queue store is down");
  });

  it("notes a watermark that has never moved", () => {
    const view = pipelinePanel(
      summary({
        ledger: { ...summary().ledger, transactions: 5 },
        featureRows: 0,
        lag: 5,
      }),
    );

    expect(view.status).toBe("pending");
    expect(view.detail).toContain("has not applied an event yet");
  });

  it("never reports an unreadable ledger as zero lag", () => {
    const view = pipelinePanel(
      summary({
        ledger: {
          ...summary().ledger,
          status: "unknown",
          transactions: null,
          error: "LEDGER_URL is not set",
        },
        featureRows: 30_010,
        lag: null,
      }),
    );

    expect(view.status).toBe("unmeasured");
    expect(view.tone).toBe("rose");
    expect(view.lag).toBeNull();
    expect(view.surplus).toBeNull();
    expect(view.ledgerTransactions).toBeNull();
    expect(view.detail).toContain("LEDGER_URL is not set");
    expect(view.title).toBe("Lag unmeasured");
  });

  it("reports analytics ahead of a truncated ledger instead of a false caught-up", () => {
    const view = pipelinePanel(
      summary({
        ledger: { ...summary().ledger, transactions: 0 },
        featureRows: 30_010,
        lag: 0,
      }),
    );

    expect(view.status).toBe("ahead");
    expect(view.tone).toBe("amber");
    expect(view.surplus).toBe(30_010);
    expect(view.detail).toContain("30,010 rows");
  });

  it("reports an empty sandbox", () => {
    const view = pipelinePanel(summary());

    expect(view.status).toBe("empty");
    expect(view.tone).toBe("slate");
    expect(view.surplus).toBe(0);
  });

  it("keeps the numbers when health could not be read", () => {
    const view = pipelinePanel(
      summary({ ledger: { ...summary().ledger, transactions: 30_010 }, featureRows: 30_010 }),
      null,
    );

    expect(view.status).toBe("caught-up");
    expect(view.stores).toBeNull();
    expect(view.queueStalled).toBe(false);
  });

  it("carries the ingest watermark through unchanged", () => {
    const ingest = {
      lastProcessedEventAt: "2026-02-01T10:00:00.000Z",
      processedEventCount: 30_010,
      lastEventId: "evt_last",
      updatedAt: "2026-02-01T10:00:05.000Z",
    };
    const view = pipelinePanel(
      summary({ ledger: { ...summary().ledger, transactions: 30_010 }, featureRows: 30_010, ingest }),
    );

    expect(view.watermark).toEqual({
      lastProcessedEventAt: ingest.lastProcessedEventAt,
      updatedAt: ingest.updatedAt,
      lastEventId: ingest.lastEventId,
    });
    expect(view.processedEvents).toBe(30_010);
  });
});
