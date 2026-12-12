import { describe, expect, it } from "vitest";
import type { TransactionOutcomeRecord } from "../outcomes/contract.js";
import {
  buildOutcomeObservedEvent,
  OUTCOME_OBSERVED_EVENT_TYPE,
  OUTCOME_OBSERVED_QUEUE,
  OUTCOME_OBSERVED_SCHEMA_VERSION,
} from "./outcome-observed.js";

function committed(overrides: Partial<TransactionOutcomeRecord> = {}): TransactionOutcomeRecord {
  return {
    id: "out_0001",
    transactionId: "txn_000001",
    source: "chargeback",
    outcome: "bad",
    riskType: "velocity",
    observedAt: new Date("2025-04-14T10:32:00.000Z"),
    amountCents: 4_200,
    createdAt: new Date("2025-04-14T10:33:00.000Z"),
    ...overrides,
  };
}

const publishedAt = new Date("2025-04-14T10:33:00.120Z");

describe("buildOutcomeObservedEvent", () => {
  it("wraps the committed outcome in an OutcomeObserved v1 envelope", () => {
    const event = buildOutcomeObservedEvent(committed(), { eventId: "evt_0001", publishedAt });

    expect(event.eventType).toBe(OUTCOME_OBSERVED_EVENT_TYPE);
    expect(event.eventType).toBe("OutcomeObserved");
    expect(event.schemaVersion).toBe(OUTCOME_OBSERVED_SCHEMA_VERSION);
    expect(event.schemaVersion).toBe(1);
    expect(event.eventId).toBe("evt_0001");
    expect(event.publishedAt).toBe("2025-04-14T10:33:00.120Z");
    expect(OUTCOME_OBSERVED_QUEUE).toBe("outcome-observed");
  });

  it("carries the outcome identity, provenance, observed time, and amount", () => {
    const event = buildOutcomeObservedEvent(
      committed({
        id: "out_0002",
        transactionId: "txn_000002",
        source: "manager_override",
        outcome: "clean",
        riskType: "none",
        observedAt: new Date("2025-02-03T18:05:00.000Z"),
        amountCents: null,
      }),
      { eventId: "evt_0002", publishedAt },
    );

    expect(event.outcome).toEqual({
      id: "out_0002",
      transactionId: "txn_000002",
      source: "manager_override",
      outcome: "clean",
      riskType: "none",
      observedAt: "2025-02-03T18:05:00.000Z",
      amountCents: null,
    });
    expect(event.outcome).not.toHaveProperty("createdAt");
  });

  it("generates a unique event id and the current publish time by default", () => {
    const first = buildOutcomeObservedEvent(committed());
    const second = buildOutcomeObservedEvent(committed());

    expect(first.eventId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(second.eventId).not.toBe(first.eventId);
    expect(new Date(first.publishedAt).toISOString()).toBe(first.publishedAt);
  });

  it("serializes timestamps as strings so the payload survives the queue", () => {
    const event = buildOutcomeObservedEvent(committed(), { eventId: "evt_0003", publishedAt });

    const roundTripped = JSON.parse(JSON.stringify(event)) as typeof event;

    expect(roundTripped).toEqual(event);
    expect(typeof roundTripped.publishedAt).toBe("string");
    expect(typeof roundTripped.outcome.observedAt).toBe("string");
  });

  it("does not mutate the committed row it is given", () => {
    const outcome = committed();
    const snapshot = structuredClone(outcome);

    buildOutcomeObservedEvent(outcome, { eventId: "evt_0004", publishedAt });

    expect(outcome).toEqual(snapshot);
    expect(outcome.observedAt).toBeInstanceOf(Date);
    expect(outcome.createdAt).toBeInstanceOf(Date);
  });
});
