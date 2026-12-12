/**
 * `OutcomeObserved` v1 parsing and validation.
 *
 * The outcome consumer's contract is the same "drop, never crash" rule the
 * transaction consumer follows: a valid envelope becomes a replica row, a future
 * version is dropped as unknown, and every malformed v1 payload is rejected with
 * the field path that failed.
 */

import { describe, expect, it } from "vitest";
import {
  OUTCOME_OBSERVED_EVENT_TYPE,
  OUTCOME_OBSERVED_QUEUE,
  parseOutcomeObservedEvent,
} from "./outcome-event.js";

/** A complete v1 envelope; tests override one field at a time. */
function event(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    eventType: OUTCOME_OBSERVED_EVENT_TYPE,
    schemaVersion: 1,
    eventId: "0f0c2b1e-6a4d-4f5c-9d3e-2b1a0c9d8e7f",
    publishedAt: "2025-01-15T12:00:00.000Z",
    outcome: {
      id: "outcome_8b0f",
      transactionId: "txn_000001",
      source: "chargeback",
      outcome: "bad",
      riskType: "velocity",
      observedAt: "2025-04-14T10:32:00.000Z",
      amountCents: 4_200,
    },
    ...overrides,
  };
}

/** An envelope with one outcome field replaced. */
function withOutcome(patch: Record<string, unknown>): Record<string, unknown> {
  const base = event();
  return { ...base, outcome: { ...(base.outcome as Record<string, unknown>), ...patch } };
}

describe("parseOutcomeObservedEvent: valid payload", () => {
  it("parses every field into the replica row shape", () => {
    const result = parseOutcomeObservedEvent(event());

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.event).toEqual({
      eventId: "0f0c2b1e-6a4d-4f5c-9d3e-2b1a0c9d8e7f",
      publishedAt: new Date("2025-01-15T12:00:00.000Z"),
      outcome: {
        outcomeId: "outcome_8b0f",
        transactionId: "txn_000001",
        source: "chargeback",
        outcome: "bad",
        riskType: "velocity",
        observedAt: new Date("2025-04-14T10:32:00.000Z"),
        amountCents: 4_200,
      },
    });
    expect(OUTCOME_OBSERVED_QUEUE).toBe("outcome-observed");
  });

  it("treats an absent or null observed amount as null", () => {
    for (const patch of [{ amountCents: undefined }, { amountCents: null }]) {
      const result = parseOutcomeObservedEvent(withOutcome(patch));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.event.outcome.amountCents).toBeNull();
    }
  });

  it.each(["bad", "clean"])("accepts the %s observation", (outcome) => {
    const result = parseOutcomeObservedEvent(withOutcome({ outcome }));
    expect(result.ok).toBe(true);
  });

  it.each(["chargeback", "audit_finding", "manager_override"])("accepts the %s source", (source) => {
    const result = parseOutcomeObservedEvent(withOutcome({ source }));
    expect(result.ok).toBe(true);
  });

  it("ignores unknown fields so a v1 producer can add one", () => {
    const result = parseOutcomeObservedEvent({
      ...event({ futureEnvelopeField: "ignored" }),
      outcome: { ...(event().outcome as Record<string, unknown>), futureOutcomeField: 1 },
    });

    expect(result.ok).toBe(true);
  });
});

describe("parseOutcomeObservedEvent: unknown schema version", () => {
  it.each([2, 3, 0, -1])("drops schemaVersion %i as an unknown version", (schemaVersion) => {
    const result = parseOutcomeObservedEvent(event({ schemaVersion }));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("UNKNOWN_SCHEMA_VERSION");
    expect(result.field).toBe("schemaVersion");
  });

  it("checks the version before the envelope shape", () => {
    const result = parseOutcomeObservedEvent({
      eventType: "OutcomeObserved",
      schemaVersion: 2,
      // A v2 shape this consumer knows nothing about.
      outcome: { id: 7 },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("UNKNOWN_SCHEMA_VERSION");
  });
});

describe("parseOutcomeObservedEvent: invalid payload", () => {
  it.each([
    ["a non-object payload", null, "event"],
    ["a missing eventType", { ...event(), eventType: undefined }, "eventType"],
    ["a wrong eventType", { ...event(), eventType: "TransactionCreated" }, "eventType"],
    ["a missing eventId", { ...event(), eventId: undefined }, "eventId"],
    ["a missing publishedAt", { ...event(), publishedAt: undefined }, "publishedAt"],
    ["a non-ISO publishedAt", { ...event(), publishedAt: "yesterday" }, "publishedAt"],
    ["a missing outcome", { ...event(), outcome: undefined }, "outcome"],
    ["an outcome that is not an object", { ...event(), outcome: "bad" }, "outcome"],
  ])("drops %s", (_label, payload, field) => {
    const result = parseOutcomeObservedEvent(payload);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("INVALID_EVENT");
    expect(result.field).toBe(field);
  });

  it.each([
    ["a missing id", { id: undefined }, "outcome.id"],
    ["a malformed id", { id: "outcome id" }, "outcome.id"],
    ["a missing transaction id", { transactionId: undefined }, "outcome.transactionId"],
    ["a malformed transaction id", { transactionId: " txn " }, "outcome.transactionId"],
    ["an unknown source", { source: "pending" }, "outcome.source"],
    ["an assumed-clean source", { source: "assumed_clean" }, "outcome.source"],
    ["an unknown outcome", { outcome: "unknown" }, "outcome.outcome"],
    ["a missing riskType", { riskType: undefined }, "outcome.riskType"],
    ["an empty riskType", { riskType: "  " }, "outcome.riskType"],
    ["an oversized riskType", { riskType: "x".repeat(101) }, "outcome.riskType"],
    ["a malformed observedAt", { observedAt: "2025-04-14" }, "outcome.observedAt"],
    ["a fractional amount", { amountCents: 12.5 }, "outcome.amountCents"],
    ["a negative amount", { amountCents: -1 }, "outcome.amountCents"],
    ["an over-range amount", { amountCents: 2_147_483_648 }, "outcome.amountCents"],
  ])("drops %s", (_label, patch, field) => {
    const result = parseOutcomeObservedEvent(withOutcome(patch));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("INVALID_EVENT");
    expect(result.field).toBe(field);
  });
});
