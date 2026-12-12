/**
 * Ledger intake integration test against a real Postgres 16 database.
 *
 * Skipped unless `LEDGER_TEST_DATABASE_URL` points at a disposable database
 * with the ledger migration applied:
 *
 *   LEDGER_DATABASE_URL=$LEDGER_TEST_DATABASE_URL npm run db:migrate --workspace apps/ledger
 *   LEDGER_TEST_DATABASE_URL=postgresql://... npx vitest run apps/ledger/src/transactions
 *
 * The test truncates the ledger tables between cases; never point it at the
 * sandbox database.
 */

import Fastify, { type FastifyInstance, type LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient } from "#prisma";
import type { ErrorEnvelope, IngestResponse, IngestTransactionRequest } from "./contract.js";
import { createPrismaTransactionWriter } from "./prisma-writer.js";
import { registerTransactionRoutes } from "./routes.js";
import { createIngestService, type IngestService } from "./service.js";
import { parseIngestRequest } from "./validate.js";

const TEST_DATABASE_URL = process.env.LEDGER_TEST_DATABASE_URL?.trim();
const describeWithDatabase =
  TEST_DATABASE_URL === undefined || TEST_DATABASE_URL.length === 0 ? describe.skip : describe;

/** A valid row; `id` changes keep each row unique. */
function transaction(id: string, overrides: Partial<IngestTransactionRequest> = {}): IngestTransactionRequest {
  return {
    id,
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
  };
}

describeWithDatabase("ledger transaction intake (Postgres)", () => {
  const databaseUrl = TEST_DATABASE_URL as string;

  let app: FastifyInstance;
  let prisma: PrismaClient;
  let service: IngestService;

  async function counts(): Promise<{
    transactions: number;
    departments: number;
    employees: number;
    merchants: number;
  }> {
    const [transactions, departments, employees, merchants] = await Promise.all([
      prisma.transaction.count(),
      prisma.department.count(),
      prisma.employee.count(),
      prisma.merchant.count(),
    ]);
    return { transactions, departments, employees, merchants };
  }

  async function post(payload: object): Promise<LightMyRequestResponse> {
    return app.inject({ method: "POST", url: "/transactions", payload });
  }

  beforeAll(async () => {
    prisma = new PrismaClient({ datasourceUrl: databaseUrl });
    await prisma.$connect();
    try {
      await prisma.$queryRawUnsafe('SELECT 1 FROM "Transaction" LIMIT 1');
    } catch (error) {
      throw new Error(
        "LEDGER_TEST_DATABASE_URL does not have the ledger schema; run `LEDGER_DATABASE_URL=<url> npm run db:migrate --workspace apps/ledger` first",
        { cause: error },
      );
    }

    service = createIngestService(createPrismaTransactionWriter(databaseUrl));
    app = Fastify({ logger: false });
    registerTransactionRoutes(app, { ingest: service });
    await app.ready();
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE TABLE "Transaction", "Employee", "Merchant", "Department" CASCADE',
    );
  });

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
  });

  it("persists a valid batch and the master data it references in one atomic write", async () => {
    const response = await post({
      transactions: [
        transaction("txn_a"),
        transaction("txn_b", {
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
          riskOutcome: "bad",
          riskType: "velocity",
          outcomeSource: "chargeback",
          labelMaturedAt: "2025-04-24T18:05:00.000Z",
          riskScore: 78,
          riskEngineVersion: "risk-engine-sim@1",
          riskScoreAsOf: "2025-02-03T18:05:00.000Z",
        }),
      ],
    });

    expect(response.statusCode).toBe(201);
    expect(response.json() as IngestResponse).toEqual({ accepted: 2, rejected: 0 });
    expect(await counts()).toEqual({
      transactions: 2,
      departments: 2,
      employees: 2,
      merchants: 2,
    });

    const first = await prisma.transaction.findUniqueOrThrow({ where: { id: "txn_a" } });
    expect(first).toMatchObject({
      employeeId: "emp_001",
      merchantId: "mer_001",
      amountCents: 4_200,
      currency: "USD",
      description: "Team lunch",
      isStory: false,
      riskOutcome: "unknown",
      riskType: "none",
      outcomeSource: "pending",
      labelMaturedAt: null,
      riskScore: null,
      riskEngineVersion: null,
      riskScoreAsOf: null,
    });
    expect(first.occurredAt.toISOString()).toBe("2025-01-14T10:32:00.000Z");

    const second = await prisma.transaction.findUniqueOrThrow({ where: { id: "txn_b" } });
    expect(second).toMatchObject({
      amountCents: 18_500,
      currency: "EUR",
      isStory: true,
      riskOutcome: "bad",
      riskType: "velocity",
      outcomeSource: "chargeback",
      riskScore: 78,
      riskEngineVersion: "risk-engine-sim@1",
    });
    expect(second.labelMaturedAt?.toISOString()).toBe("2025-04-24T18:05:00.000Z");
    expect(second.riskScoreAsOf?.toISOString()).toBe("2025-02-03T18:05:00.000Z");

    const employee = await prisma.employee.findUniqueOrThrow({ where: { id: "emp_002" } });
    expect(employee).toMatchObject({
      name: "Jordan Patel",
      departmentId: "dep_sales",
      seniority: "Senior",
      country: "GB",
    });
    const department = await prisma.department.findUniqueOrThrow({ where: { id: "dep_sales" } });
    expect(department.name).toBe("Sales");
    const merchant = await prisma.merchant.findUniqueOrThrow({ where: { id: "mer_002" } });
    expect(merchant).toMatchObject({
      name: "Acme travel 002",
      category: "travel",
      country: "DE",
      approvedVendor: true,
    });
  });

  it("reuses existing master data instead of duplicating it", async () => {
    expect((await post({ transactions: [transaction("txn_a")] })).statusCode).toBe(201);

    const response = await post({
      transactions: [
        transaction("txn_b", {
          amountCents: 900,
          employee: {
            id: "emp_001",
            name: "Avery Chen",
            departmentId: "dep_eng",
            departmentName: "Engineering",
            seniority: "IC",
            country: "US",
          },
        }),
      ],
    });

    expect(response.statusCode).toBe(201);
    expect(response.json() as IngestResponse).toEqual({ accepted: 1, rejected: 0 });
    expect(await counts()).toEqual({
      transactions: 2,
      departments: 1,
      employees: 1,
      merchants: 1,
    });
  });

  it("reports already-committed ids as rejected duplicates and writes nothing new", async () => {
    const batch = { transactions: [transaction("txn_a"), transaction("txn_b")] };
    expect((await post(batch)).statusCode).toBe(201);

    const response = await post(batch);

    expect(response.statusCode).toBe(201);
    expect(response.json() as IngestResponse).toEqual({ accepted: 0, rejected: 2 });
    expect(await counts()).toEqual({
      transactions: 2,
      departments: 1,
      employees: 1,
      merchants: 1,
    });
  });

  it("accepts new rows and rejects committed duplicates in the same batch", async () => {
    expect((await post({ transactions: [transaction("txn_a")] })).statusCode).toBe(201);

    const response = await post({
      transactions: [transaction("txn_b"), transaction("txn_a")],
    });

    expect(response.statusCode).toBe(201);
    expect(response.json() as IngestResponse).toEqual({ accepted: 1, rejected: 1 });
    expect(await counts()).toEqual({
      transactions: 2,
      departments: 1,
      employees: 1,
      merchants: 1,
    });
  });

  it("persists nothing when one row of the batch is malformed", async () => {
    const response = await post({
      transactions: [
        transaction("txn_new"),
        transaction("txn_bad", {
          amountCents: -5,
          employee: { ...transaction("ignored").employee, id: "emp_009" },
          merchant: { ...transaction("ignored").merchant, id: "mer_009" },
        }),
      ],
    });

    expect(response.statusCode).toBe(400);
    const error = (response.json() as ErrorEnvelope).error;
    expect(error.code).toBe("INVALID_BATCH");
    expect(error.details?.[0]).toMatchObject({ index: 1, field: "amountCents" });
    expect(await counts()).toEqual({
      transactions: 0,
      departments: 0,
      employees: 0,
      merchants: 0,
    });
  });

  it("persists nothing for an empty batch", async () => {
    const response = await post({ transactions: [] });

    expect(response.statusCode).toBe(400);
    expect((response.json() as ErrorEnvelope).error.code).toBe("EMPTY_BATCH");
    expect(await counts()).toEqual({
      transactions: 0,
      departments: 0,
      employees: 0,
      merchants: 0,
    });
  });

  it("persists nothing when referenced master data conflicts with the ledger", async () => {
    expect((await post({ transactions: [transaction("txn_a")] })).statusCode).toBe(201);

    const response = await post({
      transactions: [
        transaction("txn_b", {
          employee: {
            id: "emp_001",
            name: "Avery C.",
            departmentId: "dep_eng",
            departmentName: "Engineering",
            seniority: "IC",
            country: "US",
          },
        }),
      ],
    });

    expect(response.statusCode).toBe(400);
    const error = (response.json() as ErrorEnvelope).error;
    expect(error.code).toBe("MASTER_DATA_CONFLICT");
    expect(error.details?.[0].field).toBe("employee");
    expect(await counts()).toEqual({
      transactions: 1,
      departments: 1,
      employees: 1,
      merchants: 1,
    });
    const employee = await prisma.employee.findUniqueOrThrow({ where: { id: "emp_001" } });
    expect(employee.name).toBe("Avery Chen");
  });

  it("returns committed, event-ready rows from the service seam", async () => {
    const parsed = parseIngestRequest({
      transactions: [transaction("txn_a", { isStory: true, riskOutcome: "unknown" })],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const result = await service.ingest(parsed.batch);

    expect(result.accepted).toBe(1);
    expect(result.rejected).toBe(0);
    expect(result.transactions).toHaveLength(1);
    const committed = result.transactions[0];
    expect(committed.id).toBe("txn_a");
    expect(committed.occurredAt).toBeInstanceOf(Date);
    expect(committed.employee.departmentName).toBe("Engineering");
    expect(committed.merchant.approvedVendor).toBe(false);
    expect(committed.isStory).toBe(true);
    expect(committed.riskOutcome).toBe("unknown");
    expect(committed.outcomeSource).toBe("pending");
    expect(committed.labelMaturedAt).toBeNull();
    expect(committed.riskScore).toBeNull();

    // The service resolves only after the commit, so the row is visible now.
    expect(await prisma.transaction.count()).toBe(1);
  });
});
