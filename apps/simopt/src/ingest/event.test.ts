/**
 * `TransactionCreated` v1 parsing and validation.
 *
 * The consumer's contract is "drop, never crash", so these cases are all about
 * what comes back for a payload the queue could actually hold: a valid envelope,
 * a future version, and every way a v1 payload can be malformed.
 */

import { describe, expect, it } from "vitest";
import {
  parseTransactionCreatedEvent,
  TRANSACTION_CREATED_EVENT_TYPE,
  type IngestedEvent,
} from "./event.js";

/** A complete v1 envelope; tests override one field at a time. */
function event(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    eventType: TRANSACTION_CREATED_EVENT_TYPE,
    schemaVersion: 1,
    eventId: "9f8b2c1e-6a4d-4f5c-9d3e-2b1a0c9d8e7f",
    publishedAt: "2025-01-15T12:00:00.000Z",
    transaction: {
      id: "txn_a",
      occurredAt: "2025-01-14T10:32:00.000Z",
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
      riskOutcome: "unknown",
      riskType: "none",
      outcomeSource: "pending",
      labelMaturedAt: null,
      riskScore: null,
      riskEngineVersion: null,
      riskScoreAsOf: null,
    },
    ...overrides,
  };
}

/** An envelope with one transaction field replaced. */
function withTransaction(patch: Record<string, unknown>): Record<string, unknown> {
  const base = event();
  return { ...base, transaction: { ...(base.transaction as Record<string, unknown>), ...patch } };
}

/** An envelope with one employee field replaced. */
function withEmployee(patch: Record<string, unknown>): Record<string, unknown> {
  const base = event();
  const transaction = base.transaction as Record<string, unknown>;
  return {
    ...base,
    transaction: { ...transaction, employee: { ...(transaction.employee as object), ...patch } },
  };
}

/** An envelope with one merchant field replaced. */
function withMerchant(patch: Record<string, unknown>): Record<string, unknown> {
  const base = event();
  const transaction = base.transaction as Record<string, unknown>;
  return {
    ...base,
    transaction: { ...transaction, merchant: { ...(transaction.merchant as object), ...patch } },
  };
}

function parsed(raw: unknown): IngestedEvent {
  const result = parseTransactionCreatedEvent(raw);
  if (!result.ok) {
    throw new Error(`expected a valid event, got ${result.code}: ${result.message}`);
  }
  return result.event;
}

describe("parseTransactionCreatedEvent: accepted payloads", () => {
  it("parses a complete v1 envelope into a typed event", () => {
    const result = parseTransactionCreatedEvent(
      event({
        transaction: {
          ...(event().transaction as Record<string, unknown>),
          occurredAt: "2025-02-03T18:05:00.000Z",
          amountCents: 18_500,
          currency: "EUR",
          description: "Client dinner",
          isStory: true,
          riskOutcome: "bad",
          riskType: "velocity",
          outcomeSource: "chargeback",
          labelMaturedAt: "2025-04-24T18:05:00.000Z",
          riskScore: 78,
          riskEngineVersion: "risk-engine-sim@1",
          riskScoreAsOf: "2025-02-03T18:05:00.000Z",
        },
      }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.event.eventId).toBe("9f8b2c1e-6a4d-4f5c-9d3e-2b1a0c9d8e7f");
    expect(result.event.publishedAt.toISOString()).toBe("2025-01-15T12:00:00.000Z");
    expect(result.event.transaction).toEqual({
      id: "txn_a",
      occurredAt: new Date("2025-02-03T18:05:00.000Z"),
      amountCents: 18_500,
      currency: "EUR",
      description: "Client dinner",
      isStory: true,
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
      riskScoreAsOf: new Date("2025-02-03T18:05:00.000Z"),
    });
  });

  it("keeps absent nullable label and risk fields as null", () => {
    const parsedEvent = parsed(event());
    expect(parsedEvent.transaction.labelMaturedAt).toBeNull();
    expect(parsedEvent.transaction.riskScore).toBeNull();
    expect(parsedEvent.transaction.riskEngineVersion).toBeNull();
    expect(parsedEvent.transaction.riskScoreAsOf).toBeNull();
  });

  it("applies the ledger's defaults to absent optional fields", () => {
    const base = withTransaction({});
    const transaction = base.transaction as Record<string, unknown>;
    delete transaction.currency;
    delete transaction.isStory;
    delete transaction.riskOutcome;
    delete transaction.riskType;
    delete transaction.outcomeSource;
    delete transaction.labelMaturedAt;
    delete transaction.riskScore;
    delete transaction.riskEngineVersion;
    delete transaction.riskScoreAsOf;
    delete (transaction.merchant as Record<string, unknown>).approvedVendor;

    const parsedEvent = parsed(base);

    expect(parsedEvent.transaction.currency).toBe("USD");
    expect(parsedEvent.transaction.isStory).toBe(false);
    expect(parsedEvent.transaction.riskOutcome).toBe("unknown");
    expect(parsedEvent.transaction.riskType).toBe("none");
    expect(parsedEvent.transaction.outcomeSource).toBe("pending");
    expect(parsedEvent.transaction.labelMaturedAt).toBeNull();
    expect(parsedEvent.transaction.riskScore).toBeNull();
    expect(parsedEvent.transaction.riskEngineVersion).toBeNull();
    expect(parsedEvent.transaction.riskScoreAsOf).toBeNull();
    expect(parsedEvent.transaction.merchant.approvedVendor).toBe(false);
  });

  it("ignores unknown envelope and transaction fields", () => {
    const parsedEvent = parsed(
      withTransaction({ futureField: "ignored", source: "ledger" }),
    );
    expect(parsedEvent.transaction.id).toBe("txn_a");
  });
});

describe("parseTransactionCreatedEvent: unknown schema version", () => {
  it.each([2, 3, 0, -1])("drops schemaVersion %i as an unknown version", (schemaVersion) => {
    const result = parseTransactionCreatedEvent(event({ schemaVersion }));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("UNKNOWN_SCHEMA_VERSION");
    expect(result.field).toBe("schemaVersion");
    expect(result.message).toContain("is not supported");
  });

  it("drops a future envelope before looking at its (different) shape", () => {
    const result = parseTransactionCreatedEvent({
      eventType: "TransactionCreated",
      schemaVersion: 2,
      // A v2 shape this consumer knows nothing about.
      transaction: { transaction_id: "txn_a", at: 1_736_000_000 },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("UNKNOWN_SCHEMA_VERSION");
  });

  it.each([["1"], [1.5], [null], [undefined], [true]])(
    "treats a non-integer schemaVersion (%o) as invalid rather than unknown",
    (schemaVersion) => {
      const result = parseTransactionCreatedEvent(event({ schemaVersion }));

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("INVALID_EVENT");
      expect(result.field).toBe("schemaVersion");
    },
  );
});

describe("parseTransactionCreatedEvent: invalid payloads", () => {
  it.each([
    ["null", null],
    ["undefined", undefined],
    ["a string", "TransactionCreated"],
    ["a number", 42],
    ["an array", []],
  ])("drops %s as an invalid event", (_label, raw) => {
    const result = parseTransactionCreatedEvent(raw);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("INVALID_EVENT");
    expect(result.field).toBe("event");
  });

  it("drops a payload with the wrong event type", () => {
    const result = parseTransactionCreatedEvent(event({ eventType: "TransactionDeleted" }));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("INVALID_EVENT");
    expect(result.field).toBe("eventType");
  });

  it.each([
    ["a missing eventId", { eventId: undefined }, "eventId"],
    ["an empty eventId", { eventId: "   " }, "eventId"],
    ["a numeric eventId", { eventId: 7 }, "eventId"],
    ["a missing publishedAt", { publishedAt: undefined }, "publishedAt"],
    ["a non-ISO publishedAt", { publishedAt: "yesterday" }, "publishedAt"],
    ["a missing transaction", { transaction: undefined }, "transaction"],
    ["a transaction that is not an object", { transaction: "txn_a" }, "transaction"],
  ])("drops %s", (_label, patch, field) => {
    const result = parseTransactionCreatedEvent(event(patch));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("INVALID_EVENT");
    expect(result.field).toBe(field);
  });

  it.each([
    ["amountCents of zero", { amountCents: 0 }, "transaction.amountCents"],
    ["a negative amountCents", { amountCents: -5 }, "transaction.amountCents"],
    ["a fractional amountCents", { amountCents: 12.5 }, "transaction.amountCents"],
    ["a string amountCents", { amountCents: "4200" }, "transaction.amountCents"],
    ["a non-ISO occurredAt", { occurredAt: "2025-01-14" }, "transaction.occurredAt"],
    ["a malformed id", { id: " txn a " }, "transaction.id"],
    ["an empty description", { description: "" }, "transaction.description"],
    ["a lowercase currency", { currency: "usd" }, "transaction.currency"],
    ["a non-boolean isStory", { isStory: "yes" }, "transaction.isStory"],
    ["an unknown riskOutcome", { riskOutcome: "maybe" }, "transaction.riskOutcome"],
    ["an unknown outcomeSource", { outcomeSource: "guessed" }, "transaction.outcomeSource"],
    ["an out-of-range riskScore", { riskScore: 101 }, "transaction.riskScore"],
    ["a fractional riskScore", { riskScore: 7.5 }, "transaction.riskScore"],
    ["a malformed labelMaturedAt", { labelMaturedAt: "2025-13-01T00:00:00Z" }, "transaction.labelMaturedAt"],
    ["a malformed riskScoreAsOf", { riskScoreAsOf: 12345 }, "transaction.riskScoreAsOf"],
  ])("drops %s", (_label, patch, field) => {
    const result = parseTransactionCreatedEvent(withTransaction(patch));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("INVALID_EVENT");
    expect(result.field).toBe(field);
  });

  it.each([
    ["a missing employee", undefined, "transaction.employee"],
    ["a missing department", { departmentId: undefined }, "transaction.employee.departmentId"],
    ["an empty seniority", { seniority: "" }, "transaction.employee.seniority"],
    ["a lowercase country", { country: "us" }, "transaction.employee.country"],
  ])("drops an employee with %s", (_label, patch, field) => {
    const raw =
      patch === undefined
        ? withTransaction({ employee: undefined })
        : withEmployee(patch);
    const result = parseTransactionCreatedEvent(raw);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("INVALID_EVENT");
    expect(result.field).toBe(field);
  });

  it.each([
    ["a missing merchant", undefined, "transaction.merchant"],
    ["an empty category", { category: "" }, "transaction.merchant.category"],
    ["a non-boolean approvedVendor", { approvedVendor: 1 }, "transaction.merchant.approvedVendor"],
    ["a lowercase country", { country: "de" }, "transaction.merchant.country"],
  ])("drops a merchant with %s", (_label, patch, field) => {
    const raw =
      patch === undefined ? withTransaction({ merchant: undefined }) : withMerchant(patch);
    const result = parseTransactionCreatedEvent(raw);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("INVALID_EVENT");
    expect(result.field).toBe(field);
  });

  it("drops a JSON string holding an event instead of decoding it", () => {
    const result = parseTransactionCreatedEvent(JSON.stringify(event()));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("INVALID_EVENT");
    expect(result.field).toBe("event");
  });

  it("never throws, whatever the queue stored", () => {
    const payloads: unknown[] = [
      null,
      undefined,
      0,
      "",
      Symbol("nope"),
      () => undefined,
      { schemaVersion: Number.NaN },
      { schemaVersion: 1, eventType: "TransactionCreated", transaction: [] },
      new Date(),
      new Map(),
    ];

    for (const payload of payloads) {
      const result = parseTransactionCreatedEvent(payload);
      expect(result.ok).toBe(false);
    }
  });
});
