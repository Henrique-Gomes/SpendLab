import Fastify, { type FastifyInstance, type LightMyRequestResponse } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import type { ErrorEnvelope, IngestBatch, IngestResponse } from "./contract.js";
import { MasterDataConflictError, StoreUnavailableError } from "./errors.js";
import { registerTransactionRoutes } from "./routes.js";
import { buildServer } from "../server.js";
import type { TransactionPublisher } from "../events/publisher.js";
import { createIngestService, type IngestResult, type IngestService, type TransactionWriter } from "./service.js";
import { parseIngestRequest } from "./validate.js";

const validRow = {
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
};

const secondRow = {
  ...validRow,
  id: "txn_000002",
  employee: { ...validRow.employee, id: "emp_002" },
  merchant: { ...validRow.merchant, id: "mer_002" },
};

interface FakeIngest {
  service: IngestService;
  batches: IngestBatch[];
}

function fakeIngest(
  result: IngestResult = {
    accepted: 0,
    rejected: 0,
    transactions: [],
    published: { enqueued: 0, failed: 0, errors: [] },
  },
): FakeIngest {
  const batches: IngestBatch[] = [];
  return {
    batches,
    service: {
      async ingest(batch) {
        batches.push(batch);
        return result;
      },
    },
  };
}

function failingIngest(error: Error): IngestService {
  return {
    async ingest() {
      throw error;
    },
  };
}

const apps: FastifyInstance[] = [];

function buildApp(ingest: IngestService): FastifyInstance {
  const app = Fastify({ logger: false });
  registerTransactionRoutes(app, { ingest });
  apps.push(app);
  return app;
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function post(
  app: FastifyInstance,
  payload: object,
): Promise<LightMyRequestResponse> {
  return app.inject({ method: "POST", url: "/transactions", payload });
}

function errorOf(response: { json(): unknown }): ErrorEnvelope["error"] {
  return (response.json() as ErrorEnvelope).error;
}

describe("POST /transactions", () => {
  it("returns 201 with accepted counts for a valid batch", async () => {
    const fake = fakeIngest({
      accepted: 2,
      rejected: 0,
      transactions: [],
      published: { enqueued: 2, failed: 0, errors: [] },
    });
    const app = buildApp(fake.service);

    const response = await post(app, { transactions: [validRow, secondRow] });

    expect(response.statusCode).toBe(201);
    expect(response.json() as IngestResponse).toEqual({ accepted: 2, rejected: 0 });
    expect(fake.batches).toHaveLength(1);
    expect(fake.batches[0].transactions.map((transaction) => transaction.id)).toEqual([
      "txn_000001",
      "txn_000002",
    ]);
    expect(fake.batches[0].departments).toEqual([{ id: "dep_eng", name: "Engineering" }]);
  });

  it("returns 201 with rejected duplicate counts", async () => {
    const fake = fakeIngest({
      accepted: 0,
      rejected: 2,
      transactions: [],
      published: { enqueued: 0, failed: 0, errors: [] },
    });
    const app = buildApp(fake.service);

    const response = await post(app, { transactions: [validRow, secondRow] });

    expect(response.statusCode).toBe(201);
    expect(response.json() as IngestResponse).toEqual({ accepted: 0, rejected: 2 });
  });

  it("returns 201 when the post-commit publish failed", async () => {
    // The route never sees the publisher: the service swallows the failure and
    // reports only the committed counts, so a lost event cannot fail the request.
    const writer: TransactionWriter = {
      async write() {
        const parsed = parseIngestRequest({ transactions: [validRow, secondRow] });
        if (!parsed.ok) throw new Error("fixture is invalid");
        return { accepted: parsed.batch.transactions, rejected: 0 };
      },
      async close() {},
    };
    const publisher: TransactionPublisher = {
      async publish() {
        throw new Error("db-queue is unreachable");
      },
      async close() {},
    };

    const app = buildApp(createIngestService(writer, publisher));
    const response = await post(app, { transactions: [validRow, secondRow] });

    expect(response.statusCode).toBe(201);
    expect(response.json() as IngestResponse).toEqual({ accepted: 2, rejected: 0 });
  });

  it("returns 400 for an empty batch and never calls the service", async () => {
    const fake = fakeIngest();
    const app = buildApp(fake.service);

    const response = await post(app, { transactions: [] });

    expect(response.statusCode).toBe(400);
    expect(errorOf(response).code).toBe("EMPTY_BATCH");
    expect(fake.batches).toHaveLength(0);
  });

  it("returns 400 for a malformed row and never calls the service", async () => {
    const fake = fakeIngest();
    const app = buildApp(fake.service);

    const response = await post(app, {
      transactions: [validRow, { ...secondRow, amountCents: -1 }],
    });

    expect(response.statusCode).toBe(400);
    const error = errorOf(response);
    expect(error.code).toBe("INVALID_BATCH");
    expect(error.details).toHaveLength(1);
    expect(error.details?.[0]).toMatchObject({
      index: 1,
      transactionId: "txn_000002",
      field: "amountCents",
    });
    expect(fake.batches).toHaveLength(0);
  });

  it("returns 400 for malformed JSON with the stable envelope", async () => {
    const fake = fakeIngest();
    const app = buildApp(fake.service);

    const response = await app.inject({
      method: "POST",
      url: "/transactions",
      headers: { "content-type": "application/json" },
      payload: "{\"transactions\": [",
    });

    expect(response.statusCode).toBe(400);
    expect(errorOf(response).code).toBe("INVALID_BATCH");
    expect(fake.batches).toHaveLength(0);
  });

  it("returns 400 when referenced master data conflicts with the ledger", async () => {
    const app = buildApp(
      failingIngest(
        new MasterDataConflictError([
          { field: "employee", message: 'employee "emp_001" already exists with different attributes' },
        ]),
      ),
    );

    const response = await post(app, { transactions: [validRow] });

    expect(response.statusCode).toBe(400);
    const error = errorOf(response);
    expect(error.code).toBe("MASTER_DATA_CONFLICT");
    expect(error.details).toHaveLength(1);
  });

  it("returns 503 when the ledger store is unavailable", async () => {
    const app = buildApp(
      failingIngest(new StoreUnavailableError("LEDGER_DATABASE_URL is not set")),
    );

    const response = await post(app, { transactions: [validRow] });

    expect(response.statusCode).toBe(503);
    expect(errorOf(response).code).toBe("STORE_UNAVAILABLE");
  });

  it("returns 500 when persistence fails unexpectedly", async () => {
    const app = buildApp(failingIngest(new Error("connection reset")));

    const response = await post(app, { transactions: [validRow] });

    expect(response.statusCode).toBe(500);
    expect(errorOf(response).code).toBe("INGEST_FAILED");
  });

  it("is wired into buildServer and answers 503 without a database URL", async () => {
    const app = buildServer(
      { host: "127.0.0.1", port: 0, ledgerDatabaseUrl: undefined, queueDatabaseUrl: undefined },
      { logger: false },
    );
    apps.push(app);

    const response = await post(app, { transactions: [validRow] });

    expect(response.statusCode).toBe(503);
    expect(errorOf(response).code).toBe("STORE_UNAVAILABLE");
  });

  it("keeps GET /health behavior unchanged next to the intake route", async () => {
    const app = buildServer(
      { host: "127.0.0.1", port: 0, ledgerDatabaseUrl: undefined, queueDatabaseUrl: undefined },
      { logger: false },
    );
    apps.push(app);

    const response = await app.inject({ method: "GET", url: "/health" });

    expect(response.statusCode).toBe(503);
    expect((response.json() as { ok: boolean }).ok).toBe(false);
  });
});
