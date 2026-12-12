import { describe, expect, it } from "vitest";
import { pipelinePanel } from "./pipeline";
import type { DataSummaryBody, IngestWatermark, SimoptHealthBody } from "./services/types";

/**
 * The panel is a pure interpretation of `GET /api/data/summary` (plus simopt's
 * `GET /health` for the queue probe), so these tests build the bodies directly
 * and assert the two lanes' states, tones, and the copy an operator reads.
 *
 * Both streams are covered: the transaction lane (ledger transactions against
 * feature rows) and the outcome lane (source observations against the ClickHouse
 * `transaction_outcomes` replica the labels are derived from). They are
 * independent — one can be caught up while the other lags — and each lane's
 * status must be honest on its own.
 */

function watermark(overrides: Partial<IngestWatermark> = {}): IngestWatermark {
  return {
    lastProcessedEventAt: null,
    processedEventCount: 0,
    lastEventId: null,
    updatedAt: null,
    ...overrides,
  };
}

function summary(overrides: Partial<DataSummaryBody> = {}): DataSummaryBody {
  return {
    dataset: null,
    labels: null,
    stories: [],
    policy: null,
    transactions: { count: 0, amountCents: 0, firstAt: null, lastAt: null, stories: 0 },
    featureRows: 0,
    outcomeRows: 0,
    ingest: watermark(),
    outcomeIngest: watermark(),
    ledger: {
      status: "up",
      transactions: 0,
      outcomes: 0,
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
    outcomeLag: 0,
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

/** A fully drained seeded dataset: both streams caught up. */
function seeded(overrides: Partial<DataSummaryBody> = {}): DataSummaryBody {
  return summary({
    ledger: {
      ...summary().ledger,
      transactions: 30_010,
      outcomes: 20_472,
      totalAmountCents: 464_058_200,
    },
    featureRows: 30_010,
    outcomeRows: 20_472,
    lag: 0,
    outcomeLag: 0,
    ...overrides,
  });
}

describe("pipelinePanel — transaction lane", () => {
  it("reports caught up when lag is zero and the counts agree", () => {
    const view = pipelinePanel(seeded());

    expect(view.transactions.status).toBe("caught-up");
    expect(view.transactions.tone).toBe("emerald");
    expect(view.transactions.sourceRows).toBe(30_010);
    expect(view.transactions.analyticsRows).toBe(30_010);
    expect(view.transactions.lag).toBe(0);
    expect(view.transactions.detail).toContain("Lag is zero");
    expect(view.ledgerTotalAmountCents).toBe(464_058_200);
  });

  it("reports pending ingestion with the lag count", () => {
    const view = pipelinePanel(
      seeded({
        featureRows: 29_990,
        lag: 20,
        ingest: watermark({
          lastProcessedEventAt: "2026-01-01T00:00:00.000Z",
          processedEventCount: 29_990,
          lastEventId: "evt_1",
          updatedAt: "2026-01-01T00:00:01.000Z",
        }),
      }),
    );

    expect(view.transactions.status).toBe("pending");
    expect(view.transactions.tone).toBe("amber");
    expect(view.transactions.lag).toBe(20);
    expect(view.transactions.processedEvents).toBe(29_990);
    expect(view.transactions.detail).toContain("20 committed transactions");
    expect(view.transactions.detail).toContain("analytics is stale");
    expect(view.transactions.detail).not.toContain("queue store is down");
  });

  it("marks pending ingestion as stalled when the queue store is down", () => {
    const view = pipelinePanel(
      seeded({ featureRows: 0, lag: 30_010 }),
      health({ queue: "down" }),
    );

    expect(view.transactions.status).toBe("pending");
    expect(view.queueStalled).toBe(true);
    expect(view.stores).toEqual({ control: "up", analytics: "up", queue: "down" });
    expect(view.transactions.detail).toContain("queue store is down");
  });

  it("notes a watermark that has never moved", () => {
    const view = pipelinePanel(seeded({ ledger: { ...summary().ledger, transactions: 5 }, featureRows: 0, lag: 5 }));

    expect(view.transactions.status).toBe("pending");
    expect(view.transactions.detail).toContain("has not applied an event yet");
  });

  it("never reports an unreadable ledger as zero lag", () => {
    const view = pipelinePanel(
      seeded({
        ledger: {
          ...summary().ledger,
          status: "unknown",
          transactions: null,
          outcomes: null,
          error: "LEDGER_URL is not set",
        },
        lag: null,
        outcomeLag: null,
      }),
    );

    expect(view.transactions.status).toBe("unmeasured");
    expect(view.transactions.tone).toBe("rose");
    expect(view.transactions.lag).toBeNull();
    expect(view.transactions.surplus).toBeNull();
    expect(view.transactions.sourceRows).toBeNull();
    expect(view.transactions.detail).toContain("LEDGER_URL is not set");
    expect(view.transactions.title).toBe("Transaction lag unmeasured");
  });

  it("reports analytics ahead of a truncated ledger instead of a false caught-up", () => {
    const view = pipelinePanel(
      seeded({ ledger: { ...summary().ledger, transactions: 0, outcomes: 0 }, lag: 0, outcomeLag: 0 }),
    );

    expect(view.transactions.status).toBe("ahead");
    expect(view.transactions.tone).toBe("amber");
    expect(view.transactions.surplus).toBe(30_010);
    expect(view.transactions.detail).toContain("30,010 rows");
  });

  it("reports an empty sandbox", () => {
    const view = pipelinePanel(summary());

    expect(view.transactions.status).toBe("empty");
    expect(view.transactions.tone).toBe("slate");
    expect(view.transactions.surplus).toBe(0);
  });

  it("keeps the numbers when health could not be read", () => {
    const view = pipelinePanel(seeded(), null);

    expect(view.transactions.status).toBe("caught-up");
    expect(view.stores).toBeNull();
    expect(view.queueStalled).toBe(false);
  });

  it("carries the ingest watermark through unchanged", () => {
    const ingest = watermark({
      lastProcessedEventAt: "2026-02-01T10:00:00.000Z",
      processedEventCount: 30_010,
      lastEventId: "evt_last",
      updatedAt: "2026-02-01T10:00:05.000Z",
    });
    const view = pipelinePanel(seeded({ ingest }));

    expect(view.transactions.watermark).toEqual({
      lastProcessedEventAt: ingest.lastProcessedEventAt,
      updatedAt: ingest.updatedAt,
      lastEventId: ingest.lastEventId,
    });
    expect(view.transactions.processedEvents).toBe(30_010);
  });
});

describe("pipelinePanel — outcome lane", () => {
  it("reports the replica caught up with the source", () => {
    const view = pipelinePanel(seeded());

    expect(view.outcomes.status).toBe("caught-up");
    expect(view.outcomes.tone).toBe("emerald");
    expect(view.outcomes.sourceRows).toBe(20_472);
    expect(view.outcomes.analyticsRows).toBe(20_472);
    expect(view.outcomes.lag).toBe(0);
    expect(view.outcomes.title).toBe("Outcome replica caught up");
    expect(view.outcomes.detail).toContain("Every source observation has a replica row");
    expect(view.outcomes.detail).toContain("20,472 observations");
    expect(view.outcomes.detail).toContain("complete replica");
  });

  it("reports the replica behind with its own lag and watermark", () => {
    const outcomeIngest = watermark({
      lastProcessedEventAt: "2026-03-01T10:00:00.000Z",
      processedEventCount: 20_462,
      lastEventId: "oe_last",
      updatedAt: "2026-03-01T10:00:05.000Z",
    });
    const view = pipelinePanel(seeded({ outcomeRows: 20_462, outcomeLag: 10, outcomeIngest }));

    expect(view.outcomes.status).toBe("pending");
    expect(view.outcomes.tone).toBe("amber");
    expect(view.outcomes.lag).toBe(10);
    expect(view.outcomes.title).toBe("Outcome replica is behind");
    expect(view.outcomes.detail).toContain("10 source observations");
    expect(view.outcomes.detail).toContain("no replica row yet");
    expect(view.outcomes.detail).toContain("label view is stale");
    expect(view.outcomes.processedEvents).toBe(20_462);
    expect(view.outcomes.watermark).toEqual({
      lastProcessedEventAt: outcomeIngest.lastProcessedEventAt,
      updatedAt: outcomeIngest.updatedAt,
      lastEventId: outcomeIngest.lastEventId,
    });
    // The transaction lane is unaffected: the streams are independent.
    expect(view.transactions.status).toBe("caught-up");
  });

  it("is stalled by the same queue store as the transaction lane", () => {
    const view = pipelinePanel(
      seeded({ outcomeRows: 0, outcomeLag: 20_472 }),
      health({ queue: "down" }),
    );

    expect(view.outcomes.status).toBe("pending");
    expect(view.outcomes.detail).toContain("queue store is down");
    expect(view.outcomes.detail).toContain("outcome consumer has not applied an observation yet");
  });

  it("never reports an unreadable ledger as zero outcome lag", () => {
    const view = pipelinePanel(
      seeded({
        ledger: {
          ...summary().ledger,
          status: "unknown",
          transactions: null,
          outcomes: null,
          error: "fetch failed",
        },
        lag: null,
        outcomeLag: null,
      }),
    );

    expect(view.outcomes.status).toBe("unmeasured");
    expect(view.outcomes.tone).toBe("rose");
    expect(view.outcomes.lag).toBeNull();
    expect(view.outcomes.surplus).toBeNull();
    expect(view.outcomes.sourceRows).toBeNull();
    expect(view.outcomes.title).toBe("Outcome lag unmeasured");
    expect(view.outcomes.detail).toContain("fetch failed");
    expect(view.outcomes.detail).toContain("never as zero");
  });

  it("reports a replica ahead of a truncated source", () => {
    const view = pipelinePanel(
      seeded({ ledger: { ...summary().ledger, transactions: 0, outcomes: 0 }, lag: 0, outcomeLag: 0 }),
    );

    expect(view.outcomes.status).toBe("ahead");
    expect(view.outcomes.surplus).toBe(20_472);
    expect(view.outcomes.title).toBe("Outcome replica is ahead of the source");
    expect(view.outcomes.detail).toContain("20,472 rows");
  });

  it("reports no outcomes replicated yet on an empty sandbox", () => {
    const view = pipelinePanel(summary());

    expect(view.outcomes.status).toBe("empty");
    expect(view.outcomes.title).toBe("No outcomes replicated yet");
    expect(view.outcomes.surplus).toBe(0);
  });

  it("reports the outcome stream caught up while transactions lag", () => {
    const view = pipelinePanel(seeded({ featureRows: 30_000, lag: 10 }));

    expect(view.transactions.status).toBe("pending");
    expect(view.outcomes.status).toBe("caught-up");
    expect(view.outcomes.lag).toBe(0);
  });

  it("keeps the outcome lane readable when health could not be read", () => {
    const view = pipelinePanel(seeded(), null);

    expect(view.outcomes.status).toBe("caught-up");
    expect(view.stores).toBeNull();
  });
});
