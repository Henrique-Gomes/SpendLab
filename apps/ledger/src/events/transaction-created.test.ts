import { describe, expect, it } from "vitest";
import type { IngestTransaction } from "../transactions/contract.js";
import { parseIngestRequest } from "../transactions/validate.js";
import {
  buildTransactionCreatedEvent,
  TRANSACTION_CREATED_EVENT_TYPE,
  TRANSACTION_CREATED_SCHEMA_VERSION,
} from "./transaction-created.js";

/** Build a committed-row fixture through the real validator, not a hand cast. */
function committed(overrides: Record<string, unknown> = {}): IngestTransaction {
  const parsed = parseIngestRequest({
    transactions: [
      {
        id: "txn_000001",
        occurredAt: "2025-01-14T10:32:00.000Z",
        amountCents: 4_200,
        description: "Team lunch",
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
        ...overrides,
      },
    ],
  });
  if (!parsed.ok) {
    throw new Error(`fixture is invalid: ${JSON.stringify(parsed.issues)}`);
  }
  return parsed.batch.transactions[0];
}

const publishedAt = new Date("2025-01-14T10:32:00.120Z");

describe("buildTransactionCreatedEvent", () => {
  it("wraps the transaction in a TransactionCreated v1 envelope", () => {
    const event = buildTransactionCreatedEvent(committed(), {
      eventId: "evt_0001",
      publishedAt,
    });

    expect(event.eventType).toBe(TRANSACTION_CREATED_EVENT_TYPE);
    expect(event.eventType).toBe("TransactionCreated");
    expect(event.schemaVersion).toBe(TRANSACTION_CREATED_SCHEMA_VERSION);
    expect(event.schemaVersion).toBe(1);
    expect(event.eventId).toBe("evt_0001");
    expect(event.publishedAt).toBe("2025-01-14T10:32:00.120Z");
  });

  it("generates a unique event id and the current publish time by default", () => {
    const first = buildTransactionCreatedEvent(committed());
    const second = buildTransactionCreatedEvent(committed());

    expect(first.eventId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(second.eventId).not.toBe(first.eventId);
    expect(new Date(first.publishedAt).toISOString()).toBe(first.publishedAt);
    expect(new Date(second.publishedAt).toISOString()).toBe(second.publishedAt);
  });

  it("carries every committed field the consumer needs", () => {
    const event = buildTransactionCreatedEvent(
      committed({
        occurredAt: "2025-02-03T18:05:00.000Z",
        amountCents: 18_500,
        currency: "EUR",
        description: "Client dinner",
        isStory: true,
        employee: {
          id: "emp_002",
          name: "Jordan Patel",
          departmentId: "dep_sales",
          departmentName: "Sales",
          seniority: "Senior",
          country: "GB",
        },
        merchant: {
          id: "mer_002",
          name: "Acme travel 002",
          category: "travel",
          country: "DE",
          approvedVendor: true,
        },
        riskScore: 78,
        riskEngineVersion: "risk-engine-sim@1",
        riskScoreAsOf: "2025-02-03T18:05:00.000Z",
      }),
      { eventId: "evt_0002", publishedAt },
    );

    expect(event.transaction).toEqual({
      id: "txn_000001",
      occurredAt: "2025-02-03T18:05:00.000Z",
      amountCents: 18_500,
      currency: "EUR",
      description: "Client dinner",
      isStory: true,
      employee: {
        id: "emp_002",
        name: "Jordan Patel",
        departmentId: "dep_sales",
        departmentName: "Sales",
        seniority: "Senior",
        country: "GB",
      },
      merchant: {
        id: "mer_002",
        name: "Acme travel 002",
        category: "travel",
        country: "DE",
        approvedVendor: true,
      },
      riskScore: 78,
      riskEngineVersion: "risk-engine-sim@1",
      riskScoreAsOf: "2025-02-03T18:05:00.000Z",
    });
  });

  it("does not carry outcome labels; only the report-only risk-engine fields", () => {
    const event = buildTransactionCreatedEvent(
      committed({
        riskScore: 12,
        riskEngineVersion: "risk-engine-sim@1",
        riskScoreAsOf: "2025-01-14T10:32:00.000Z",
      }),
      { eventId: "evt_0003", publishedAt },
    );

    expect(event.transaction).not.toHaveProperty("riskOutcome");
    expect(event.transaction).not.toHaveProperty("riskType");
    expect(event.transaction).not.toHaveProperty("outcomeSource");
    expect(event.transaction).not.toHaveProperty("labelMaturedAt");
    expect(event.transaction.riskScore).toBe(12);
    expect(event.transaction.riskEngineVersion).toBe("risk-engine-sim@1");
  });

  it("keeps null risk-engine fields null", () => {
    const event = buildTransactionCreatedEvent(committed(), { eventId: "evt_0004", publishedAt });

    expect(event.transaction.riskScore).toBeNull();
    expect(event.transaction.riskEngineVersion).toBeNull();
    expect(event.transaction.riskScoreAsOf).toBeNull();
  });

  it("serializes timestamps as strings so the payload survives the queue", () => {
    const event = buildTransactionCreatedEvent(
      committed({
        riskScore: 12,
        riskEngineVersion: "risk-engine-sim@1",
        riskScoreAsOf: "2025-01-14T10:32:00.000Z",
      }),
      { eventId: "evt_0005", publishedAt },
    );

    const roundTripped = JSON.parse(JSON.stringify(event)) as typeof event;

    expect(roundTripped).toEqual(event);
    expect(typeof roundTripped.transaction.occurredAt).toBe("string");
    expect(typeof roundTripped.transaction.riskScoreAsOf).toBe("string");
  });

  it("does not mutate the committed row it is given", () => {
    const transaction = committed({
      riskScore: 12,
      riskEngineVersion: "risk-engine-sim@1",
      riskScoreAsOf: "2025-01-14T10:32:00.000Z",
    });
    const snapshot = structuredClone(transaction);

    buildTransactionCreatedEvent(transaction, { eventId: "evt_0006", publishedAt });

    expect(transaction).toEqual(snapshot);
    expect(transaction.occurredAt).toBeInstanceOf(Date);
    expect(transaction.riskScoreAsOf).toBeInstanceOf(Date);
  });
});
