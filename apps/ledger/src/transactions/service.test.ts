import { describe, expect, it } from "vitest";
import type {
  PublishResult,
  PublisherLogger,
  TransactionPublisher,
} from "../events/publisher.js";
import type { IngestBatch, IngestTransaction } from "./contract.js";
import { createIngestService, type TransactionWriteResult, type TransactionWriter } from "./service.js";
import { createIngestBatch, parseIngestRequest } from "./validate.js";

function committedRows(count: number): IngestTransaction[] {
  const parsed = parseIngestRequest({
    transactions: Array.from({ length: count }, (_unused, index) => ({
      id: `txn_${String(index).padStart(6, "0")}`,
      occurredAt: "2025-01-14T10:32:00.000Z",
      amountCents: 4_200 + index,
      description: `Team lunch ${index}`,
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
    })),
  });
  if (!parsed.ok) {
    throw new Error(`fixture is invalid: ${JSON.stringify(parsed.issues)}`);
  }
  return parsed.batch.transactions;
}

/** Minimal batch: the service never inspects it beyond handing it to the writer. */
function batch(): IngestBatch {
  return createIngestBatch(committedRows(3));
}

interface Harness {
  service: ReturnType<typeof createIngestService>;
  calls: string[];
  published: string[][];
}

function harness(
  writeResult: TransactionWriteResult,
  publish: (transactions: readonly IngestTransaction[]) => Promise<PublishResult>,
  logger?: PublisherLogger,
): Harness {
  const calls: string[] = [];
  const published: string[][] = [];

  const writer: TransactionWriter = {
    async write() {
      calls.push("write");
      return writeResult;
    },
    async close() {},
  };

  const publisher: TransactionPublisher = {
    async publish(transactions) {
      calls.push("publish");
      published.push(transactions.map((transaction) => transaction.id));
      return publish(transactions);
    },
    async close() {},
  };

  return { service: createIngestService(writer, publisher, logger), calls, published };
}

describe("createIngestService (commit-then-publish)", () => {
  it("publishes the committed rows, in request order, after the write resolves", async () => {
    const rows = committedRows(3);
    const test = harness({ accepted: rows, rejected: 0 }, async (transactions) => ({
      enqueued: transactions.length,
      failed: 0,
      errors: [],
    }));

    const result = await test.service.ingest(batch());

    expect(test.calls).toEqual(["write", "publish"]);
    expect(test.published).toEqual([["txn_000000", "txn_000001", "txn_000002"]]);
    expect(result.accepted).toBe(3);
    expect(result.rejected).toBe(0);
    expect(result.transactions.map((transaction) => transaction.id)).toEqual([
      "txn_000000",
      "txn_000001",
      "txn_000002",
    ]);
    expect(result.published).toEqual({ enqueued: 3, failed: 0, errors: [] });
  });

  it("publishes only accepted rows, never duplicate rejects", async () => {
    const rows = committedRows(2);
    const test = harness({ accepted: [rows[1]], rejected: 1 }, async (transactions) => ({
      enqueued: transactions.length,
      failed: 0,
      errors: [],
    }));

    const result = await test.service.ingest(batch());

    expect(test.published).toEqual([["txn_000001"]]);
    expect(result).toMatchObject({ accepted: 1, rejected: 1 });
  });

  it("does not call the publisher when every row was a duplicate", async () => {
    const test = harness({ accepted: [], rejected: 3 }, async () => {
      throw new Error("the publisher must not be called");
    });

    const result = await test.service.ingest(batch());

    expect(test.calls).toEqual(["write"]);
    expect(result).toMatchObject({
      accepted: 0,
      rejected: 3,
      published: { enqueued: 0, failed: 0, errors: [] },
    });
  });

  it("keeps the committed counts when the publisher reports a failure", async () => {
    const rows = committedRows(2);
    const logs: { context: Record<string, unknown>; message: string }[] = [];
    const logger: PublisherLogger = {
      error(context, message) {
        logs.push({ context, message });
      },
    };
    const test = harness({ accepted: rows, rejected: 0 }, async () => ({
      enqueued: 0,
      failed: 2,
      errors: ["db-queue is unreachable"],
    }), logger);

    const result = await test.service.ingest(batch());

    expect(result.accepted).toBe(2);
    expect(result.transactions).toHaveLength(2);
    expect(result.published).toEqual({
      enqueued: 0,
      failed: 2,
      errors: ["db-queue is unreachable"],
    });
    expect(logs).toHaveLength(1);
    expect(logs[0].context).toMatchObject({ failed: 2, enqueued: 0, committed: 2 });
    expect(logs[0].message).toContain("publish failed");
  });

  it("swallows a publisher that throws despite the interface", async () => {
    const rows = committedRows(1);
    const logs: string[] = [];
    const test = harness({ accepted: rows, rejected: 0 }, async () => {
      throw new Error("unexpected queue client crash");
    }, {
      error(_context, message) {
        logs.push(message);
      },
    });

    const result = await test.service.ingest(batch());

    expect(result.accepted).toBe(1);
    expect(result.published).toEqual({
      enqueued: 0,
      failed: 1,
      errors: ["unexpected queue client crash"],
    });
    expect(logs).toHaveLength(1);
  });
});
