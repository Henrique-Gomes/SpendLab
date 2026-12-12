/**
 * Ledger Postgres integration suite: atomic intake, commit-then-publish, and the
 * deterministic seed loader.
 *
 * The intake suite is skipped unless `LEDGER_TEST_DATABASE_URL` points at a
 * disposable database with the ledger migration applied; the publisher and seed
 * suites additionally need `QUEUE_TEST_DATABASE_URL`, an empty database where
 * pg-boss migrates its own `pgboss` schema:
 *
 *   LEDGER_DATABASE_URL=$LEDGER_TEST_DATABASE_URL npm run db:migrate --workspace apps/ledger
 *   LEDGER_TEST_DATABASE_URL=postgresql://... QUEUE_TEST_DATABASE_URL=postgresql://... \
 *     npx vitest run apps/ledger/src/transactions
 *
 * All suites live in one file on purpose: they truncate the same ledger tables,
 * and vitest runs test files in parallel, so two files against one disposable
 * database would race. Neither suite ever points at the sandbox databases.
 */

import Fastify, { type FastifyInstance, type LightMyRequestResponse } from "fastify";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient } from "#prisma";
import {
  createPgBossPublisher,
  type TransactionPublisher,
} from "../events/publisher.js";
import {
  OUTCOME_OBSERVED_EVENT_TYPE,
  OUTCOME_OBSERVED_QUEUE,
  OUTCOME_OBSERVED_SCHEMA_VERSION,
  type OutcomeObservedEventV1,
} from "../events/outcome-observed.js";
import {
  TRANSACTION_CREATED_EVENT_TYPE,
  TRANSACTION_CREATED_QUEUE,
  TRANSACTION_CREATED_SCHEMA_VERSION,
  type TransactionCreatedEventV1,
} from "../events/transaction-created.js";
import {
  EXPECTED_DEPARTMENTS,
  EXPECTED_EMPLOYEES,
  EXPECTED_MERCHANTS,
  EXPECTED_TOTAL_AMOUNT_CENTS,
  EXPECTED_TRANSACTIONS,
  REFERENCE_FINGERPRINT,
} from "../seed/dataset.js";
import { createPrismaOutcomeWriter } from "../outcomes/prisma-writer.js";
import { registerOutcomeRoutes } from "../outcomes/routes.js";
import { createOutcomeService } from "../outcomes/service.js";
import { createPrismaLedgerMetaStore } from "../seed/ledger-meta.js";
import { seedLedger } from "../seed/seed.js";
import { buildServer } from "../server.js";
import type { HealthBody } from "../health/routes.js";
import type { ResetDatasetSummary, ResetSummary } from "../admin/reset.js";
import { registerMasterDataRoutes } from "../master-data/routes.js";
import {
  createPrismaMasterDataStore,
  type MasterData,
} from "../master-data/store.js";
import type { ErrorEnvelope, IngestResponse, IngestTransactionRequest } from "./contract.js";
import { createPrismaTransactionWriter } from "./prisma-writer.js";
import { registerTransactionRoutes } from "./routes.js";
import { createIngestService, type IngestService } from "./service.js";
import { parseIngestRequest } from "./validate.js";

const TEST_DATABASE_URL = process.env.LEDGER_TEST_DATABASE_URL?.trim();
const describeWithDatabase =
  TEST_DATABASE_URL === undefined || TEST_DATABASE_URL.length === 0 ? describe.skip : describe;

const TEST_QUEUE_DATABASE_URL = process.env.QUEUE_TEST_DATABASE_URL?.trim();
const describeWithQueue =
  TEST_DATABASE_URL === undefined ||
  TEST_DATABASE_URL.length === 0 ||
  TEST_QUEUE_DATABASE_URL === undefined ||
  TEST_QUEUE_DATABASE_URL.length === 0
    ? describe.skip
    : describe;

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

  /** Committed rows handed to the publisher by the last `service.ingest` call. */
  const published: string[][] = [];
  const recordingPublisher: TransactionPublisher = {
    async publish(transactions) {
      published.push(transactions.map((transaction) => transaction.id));
      return { enqueued: transactions.length, failed: 0, errors: [] };
    },
    async close() {},
  };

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

    service = createIngestService(createPrismaTransactionWriter(databaseUrl), recordingPublisher);
    app = Fastify({ logger: false });
    registerTransactionRoutes(app, { ingest: service });
    await app.ready();
  });

  beforeEach(async () => {
    published.length = 0;
    await prisma.$executeRawUnsafe(
      'TRUNCATE TABLE "transaction_outcomes", "Transaction", "Employee", "Merchant", "Department", "LedgerMeta" CASCADE',
    );
  });

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
  });

  it("stores outcome labels only in transaction_outcomes, not on transactions", async () => {
    const rows = await prisma.$queryRawUnsafe<{ table_name: string; column_name: string }[]>(
      `SELECT table_name, column_name
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name IN ('Transaction', 'transaction_outcomes')
        ORDER BY table_name, ordinal_position`,
    );

    const columns = (table: string) =>
      rows.filter((row) => row.table_name === table).map((row) => row.column_name);

    expect(columns("Transaction")).toEqual([
      "id",
      "employeeId",
      "merchantId",
      "amountCents",
      "currency",
      "occurredAt",
      "description",
      "isStory",
      "riskScore",
      "riskEngineVersion",
      "riskScoreAsOf",
      "createdAt",
    ]);
    expect(columns("transaction_outcomes")).toEqual([
      "id",
      "transactionId",
      "source",
      "outcome",
      "riskType",
      "observedAt",
      "amountCents",
      "createdAt",
    ]);

    const indexes = await prisma.$queryRawUnsafe<{ indexname: string }[]>(
      `SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'transaction_outcomes'
        ORDER BY indexname`,
    );
    expect(indexes.map((row) => row.indexname)).toEqual([
      "transaction_outcomes_observedAt_idx",
      "transaction_outcomes_pkey",
      "transaction_outcomes_transactionId_observedAt_idx",
    ]);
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
      riskScore: 78,
      riskEngineVersion: "risk-engine-sim@1",
    });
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
      transactions: [transaction("txn_a", { isStory: true })],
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
    expect(committed.riskScore).toBeNull();

    // The service resolves only after the commit, so the row is visible now.
    expect(await prisma.transaction.count()).toBe(1);

    // ... and the publisher sees exactly the committed row, once.
    expect(published).toEqual([["txn_a"]]);
    expect(result.published).toEqual({ enqueued: 1, failed: 0, errors: [] });
  });

  it("publishes only accepted rows, never a duplicate reject", async () => {
    expect((await post({ transactions: [transaction("txn_a")] })).statusCode).toBe(201);
    published.length = 0;

    const response = await post({
      transactions: [transaction("txn_b"), transaction("txn_a")],
    });

    expect(response.statusCode).toBe(201);
    expect(response.json() as IngestResponse).toEqual({ accepted: 1, rejected: 1 });
    expect(published).toEqual([["txn_b"]]);
  });
});

/** A port nothing listens on: connecting fails immediately with ECONNREFUSED. */
const UNREACHABLE_QUEUE_URL = "postgresql://verify:verify@127.0.0.1:1/queue_verify";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface QueueJobRow {
  id: string;
  name: string;
  data: TransactionCreatedEventV1;
  retry_limit: number;
  retry_delay: number;
  retry_backoff: boolean;
  dead_letter: string | null;
  state: string;
}

interface OutcomeQueueJobRow extends Omit<QueueJobRow, "data"> {
  data: OutcomeObservedEventV1;
}

describeWithQueue("TransactionCreated publisher (Postgres ledger + queue)", () => {
  const databaseUrl = TEST_DATABASE_URL as string;
  const queueUrl = TEST_QUEUE_DATABASE_URL as string;

  let app: FastifyInstance;
  let prisma: PrismaClient;
  let queue: Pool;
  let publisher: ReturnType<typeof createPgBossPublisher>;
  let service: IngestService;
  let outcomeWriter: ReturnType<typeof createPrismaOutcomeWriter>;

  async function post(payload: object): Promise<LightMyRequestResponse> {
    return app.inject({ method: "POST", url: "/transactions", payload });
  }

  async function postOutcome(
    transactionId: string,
    payload: object,
  ): Promise<LightMyRequestResponse> {
    return app.inject({
      method: "POST",
      url: `/transactions/${transactionId}/outcomes`,
      payload,
    });
  }

  async function queueTableExists(): Promise<boolean> {
    const { rows } = await queue.query<{ exists: boolean }>(
      "SELECT to_regclass('pgboss.job') IS NOT NULL AS exists",
    );
    return rows[0]?.exists === true;
  }

  async function jobs(): Promise<QueueJobRow[]> {
    if (!(await queueTableExists())) {
      return [];
    }
    const { rows } = await queue.query<QueueJobRow>(
      `SELECT id, name, data, retry_limit, retry_delay, retry_backoff, dead_letter, state
         FROM pgboss.job
        WHERE name = $1
        ORDER BY created_on, id`,
      [TRANSACTION_CREATED_QUEUE],
    );
    return rows;
  }

  /** Queued outcome events, oldest first. */
  async function outcomeJobs(): Promise<OutcomeQueueJobRow[]> {
    if (!(await queueTableExists())) {
      return [];
    }
    const { rows } = await queue.query<OutcomeQueueJobRow>(
      `SELECT id, name, data, retry_limit, retry_delay, retry_backoff, dead_letter, state
         FROM pgboss.job
        WHERE name = $1
        ORDER BY created_on, id`,
      [OUTCOME_OBSERVED_QUEUE],
    );
    return rows;
  }

  /** Events keyed by the transaction id the consumer would upsert by. */
  function eventsByTransaction(rows: QueueJobRow[]): Map<string, TransactionCreatedEventV1> {
    return new Map(rows.map((row) => [row.data.transaction.id, row.data]));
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

    queue = new Pool({ connectionString: queueUrl, max: 2 });
    await queue.query("SELECT 1");

    publisher = createPgBossPublisher({ queueDatabaseUrl: queueUrl });
    service = createIngestService(createPrismaTransactionWriter(databaseUrl), publisher);
    outcomeWriter = createPrismaOutcomeWriter(databaseUrl);
    app = Fastify({ logger: false });
    registerTransactionRoutes(app, { ingest: service });
    registerOutcomeRoutes(app, {
      outcomes: createOutcomeService(outcomeWriter, publisher),
    });
    await app.ready();
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE TABLE "transaction_outcomes", "Transaction", "Employee", "Merchant", "Department", "LedgerMeta" CASCADE',
    );
    if (await queueTableExists()) {
      await queue.query("TRUNCATE TABLE pgboss.job");
    }
  });

  afterAll(async () => {
    await app?.close();
    await publisher?.close();
    await outcomeWriter?.close();
    await prisma?.$disconnect();
    await queue?.end();
  });

  it("enqueues exactly one TransactionCreated v1 event per committed transaction", async () => {
    const response = await post({
      transactions: [transaction("txn_a"), transaction("txn_b"), transaction("txn_c")],
    });

    expect(response.statusCode).toBe(201);
    expect(response.json() as IngestResponse).toEqual({ accepted: 3, rejected: 0 });
    expect(await prisma.transaction.count()).toBe(3);

    const rows = await jobs();
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.name)).toEqual([
      TRANSACTION_CREATED_QUEUE,
      TRANSACTION_CREATED_QUEUE,
      TRANSACTION_CREATED_QUEUE,
    ]);
    expect(rows.map((row) => row.data.transaction.id).sort()).toEqual([
      "txn_a",
      "txn_b",
      "txn_c",
    ]);

    for (const row of rows) {
      expect(row.state).toBe("created");
      expect(row.retry_limit).toBe(0);
      expect(row.retry_delay).toBe(0);
      expect(row.retry_backoff).toBe(false);
      expect(row.dead_letter).toBeNull();
      expect(row.data.eventType).toBe(TRANSACTION_CREATED_EVENT_TYPE);
      expect(row.data.schemaVersion).toBe(TRANSACTION_CREATED_SCHEMA_VERSION);
      expect(row.data.eventId).toMatch(UUID_PATTERN);
      expect(new Date(row.data.publishedAt).toISOString()).toBe(row.data.publishedAt);
    }
    // One publish time per request, one event id per event.
    expect(new Set(rows.map((row) => row.data.publishedAt)).size).toBe(1);
    expect(new Set(rows.map((row) => row.data.eventId)).size).toBe(3);
  });

  it("carries the committed transaction and risk-engine fields, without labels", async () => {
    const response = await post({
      transactions: [
        transaction("txn_rich", {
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
        transaction("txn_plain"),
      ],
    });

    expect(response.statusCode).toBe(201);
    const events = eventsByTransaction(await jobs());
    expect(events.size).toBe(2);

    expect(events.get("txn_rich")?.transaction).toEqual({
      id: "txn_rich",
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
    expect(events.get("txn_rich")?.transaction).not.toHaveProperty("riskOutcome");
    expect(events.get("txn_rich")?.transaction).not.toHaveProperty("labelMaturedAt");

    // Defaults applied by the ledger, nulls preserved.
    expect(events.get("txn_plain")?.transaction).toEqual({
      id: "txn_plain",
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
      riskScore: null,
      riskEngineVersion: null,
      riskScoreAsOf: null,
    });
  });

  it("publishes nothing when the same batch is re-posted", async () => {
    const batch = { transactions: [transaction("txn_a"), transaction("txn_b")] };
    expect((await post(batch)).statusCode).toBe(201);
    expect(await jobs()).toHaveLength(2);

    const response = await post(batch);

    expect(response.statusCode).toBe(201);
    expect(response.json() as IngestResponse).toEqual({ accepted: 0, rejected: 2 });
    expect(await jobs()).toHaveLength(2);
    expect(await prisma.transaction.count()).toBe(2);
  });

  it("publishes only the accepted rows of a mixed batch", async () => {
    expect((await post({ transactions: [transaction("txn_a")] })).statusCode).toBe(201);

    const response = await post({
      transactions: [transaction("txn_b"), transaction("txn_a")],
    });

    expect(response.statusCode).toBe(201);
    expect(response.json() as IngestResponse).toEqual({ accepted: 1, rejected: 1 });

    const events = eventsByTransaction(await jobs());
    expect(events.size).toBe(2);
    expect([...events.keys()].sort()).toEqual(["txn_a", "txn_b"]);
  });

  it("publishes nothing for a batch that fails validation", async () => {
    const response = await post({
      transactions: [transaction("txn_new"), transaction("txn_bad", { amountCents: -5 })],
    });

    expect(response.statusCode).toBe(400);
    expect(await jobs()).toHaveLength(0);
    expect(await prisma.transaction.count()).toBe(0);
  });

  it("creates the queue with retries and dead-lettering disabled", async () => {
    expect((await post({ transactions: [transaction("txn_a")] })).statusCode).toBe(201);

    const { rows } = await queue.query<{
      name: string;
      retry_limit: number;
      retry_delay: number;
      retry_backoff: boolean;
      dead_letter: string | null;
    }>(
      "SELECT name, retry_limit, retry_delay, retry_backoff, dead_letter FROM pgboss.queue ORDER BY name",
    );

    expect(rows).toEqual([
      {
        name: OUTCOME_OBSERVED_QUEUE,
        retry_limit: 0,
        retry_delay: 0,
        retry_backoff: false,
        dead_letter: null,
      },
      {
        name: TRANSACTION_CREATED_QUEUE,
        retry_limit: 0,
        retry_delay: 0,
        retry_backoff: false,
        dead_letter: null,
      },
    ]);
  });

  it("keeps the committed rows and answers 201 when the publish fails", async () => {
    const failingPublisher = createPgBossPublisher({ queueDatabaseUrl: UNREACHABLE_QUEUE_URL });
    const logged: { context: Record<string, unknown>; message: string }[] = [];
    const failingService = createIngestService(
      createPrismaTransactionWriter(databaseUrl),
      failingPublisher,
      {
        error(context, message) {
          logged.push({ context, message });
        },
      },
    );
    const failingApp = Fastify({ logger: false });
    registerTransactionRoutes(failingApp, { ingest: failingService });
    await failingApp.ready();

    try {
      const response = await failingApp.inject({
        method: "POST",
        url: "/transactions",
        payload: { transactions: [transaction("txn_lost"), transaction("txn_lost_2")] },
      });

      expect(response.statusCode).toBe(201);
      expect(response.json() as IngestResponse).toEqual({ accepted: 2, rejected: 0 });

      // The failure is surfaced (logged), not rethrown: ECONNREFUSED on port 1.
      expect(logged).toHaveLength(1);
      expect(logged[0].context).toMatchObject({ failed: 2, enqueued: 0 });
      expect(logged[0].message).toContain("publish failed");

      // The ledger commit stands; only the events are lost.
      const committed = await prisma.transaction.findMany({ select: { id: true } });
      expect(committed.map((row) => row.id).sort()).toEqual(["txn_lost", "txn_lost_2"]);
      expect(await jobs()).toHaveLength(0);
    } finally {
      await failingApp.close();
      await failingPublisher.close();
    }
  });

  it("publishes through the built server wiring (QUEUE_DATABASE_URL from config)", async () => {
    const server = buildServer(
      {
        host: "127.0.0.1",
        port: 0,
        ledgerDatabaseUrl: databaseUrl,
        queueDatabaseUrl: queueUrl,
      },
      { logger: false },
    );

    try {
      const response = await server.inject({
        method: "POST",
        url: "/transactions",
        payload: { transactions: [transaction("txn_wired")] },
      });

      expect(response.statusCode).toBe(201);
      expect(response.json() as IngestResponse).toEqual({ accepted: 1, rejected: 0 });

      const events = eventsByTransaction(await jobs());
      expect([...events.keys()]).toEqual(["txn_wired"]);
    } finally {
      await server.close();
    }
  });

  it("appends an outcome after the commit and publishes one OutcomeObserved v1 event", async () => {
    expect((await post({ transactions: [transaction("txn_feedback")] })).statusCode).toBe(201);

    const response = await postOutcome("txn_feedback", {
      source: "chargeback",
      outcome: "bad",
      riskType: "velocity",
      observedAt: "2025-04-14T10:32:00.000Z",
      amountCents: 4_200,
    });

    expect(response.statusCode).toBe(201);
    const body = response.json() as {
      id: string;
      transactionId: string;
      source: string;
      outcome: string;
      riskType: string;
      observedAt: string;
      amountCents: number | null;
      createdAt: string;
    };
    expect(body).toMatchObject({
      transactionId: "txn_feedback",
      source: "chargeback",
      outcome: "bad",
      riskType: "velocity",
      observedAt: "2025-04-14T10:32:00.000Z",
      amountCents: 4_200,
    });
    expect(body.id).toMatch(UUID_PATTERN);

    // The source row is durable and append-only; the event describes it.
    const stored = await prisma.transactionOutcome.findUniqueOrThrow({ where: { id: body.id } });
    expect(stored).toMatchObject({
      transactionId: "txn_feedback",
      source: "chargeback",
      outcome: "bad",
      riskType: "velocity",
    });
    expect(stored.observedAt.toISOString()).toBe("2025-04-14T10:32:00.000Z");
    expect(stored.amountCents).toBe(4_200);

    const outcomeRows = await outcomeJobs();
    expect(outcomeRows).toHaveLength(1);
    const [job] = outcomeRows;
    expect(job?.name).toBe(OUTCOME_OBSERVED_QUEUE);
    expect(job?.retry_limit).toBe(0);
    expect(job?.retry_delay).toBe(0);
    expect(job?.retry_backoff).toBe(false);
    expect(job?.dead_letter).toBeNull();
    expect(job?.data.eventType).toBe(OUTCOME_OBSERVED_EVENT_TYPE);
    expect(job?.data.schemaVersion).toBe(OUTCOME_OBSERVED_SCHEMA_VERSION);
    expect(job?.data.eventId).toMatch(UUID_PATTERN);
    expect(job?.data.outcome).toEqual({
      id: body.id,
      transactionId: "txn_feedback",
      source: "chargeback",
      outcome: "bad",
      riskType: "velocity",
      observedAt: "2025-04-14T10:32:00.000Z",
      amountCents: 4_200,
    });

    // Transaction events still carry no labels.
    const transactionEvent = eventsByTransaction(await jobs()).get("txn_feedback");
    expect(transactionEvent?.transaction).not.toHaveProperty("riskOutcome");
  });

  it("keeps multiple observations and rejects an unknown transaction", async () => {
    expect((await post({ transactions: [transaction("txn_multi")] })).statusCode).toBe(201);

    const first = await postOutcome("txn_multi", {
      source: "chargeback",
      outcome: "bad",
      riskType: "high_amount",
      observedAt: "2025-04-14T10:32:00.000Z",
    });
    const second = await postOutcome("txn_multi", {
      source: "manager_override",
      outcome: "clean",
      riskType: "none",
      observedAt: "2025-05-01T09:00:00.000Z",
    });
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    expect(await prisma.transactionOutcome.count({ where: { transactionId: "txn_multi" } })).toBe(2);

    const missing = await postOutcome("txn_missing", {
      source: "chargeback",
      outcome: "bad",
      riskType: "none",
      observedAt: "2025-04-14T10:32:00.000Z",
    });
    expect(missing.statusCode).toBe(404);
    expect((missing.json() as ErrorEnvelope).error.code).toBe("TRANSACTION_NOT_FOUND");
    expect(await prisma.transactionOutcome.count()).toBe(2);
    expect(await outcomeJobs()).toHaveLength(2);
  });
});

/**
 * Shared integration helpers for the seed, health, and reset suites.
 *
 * They truncate the same ledger tables and share one disposable queue, which is
 * why those suites live in one file: vitest runs test files in parallel, and two
 * files against one database would race.
 */

/** Empty every ledger table (children first) between cases. */
async function truncateLedgerTables(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "transaction_outcomes", "Transaction", "Employee", "Merchant", "Department", "LedgerMeta" CASCADE',
  );
}

/** Empty the ingestion queue; pg-boss creates its own schema on the first publish. */
async function clearQueueJobs(queue: Pool): Promise<void> {
  const { rows } = await queue.query<{ exists: boolean }>(
    "SELECT to_regclass('pgboss.job') IS NOT NULL AS exists",
  );
  if (rows[0]?.exists === true) {
    await queue.query("TRUNCATE TABLE pgboss.job");
  }
}

/** Every queued ingestion event, oldest first. */
async function queueJobRows(queue: Pool): Promise<QueueJobRow[]> {
  const { rows } = await queue.query<QueueJobRow>(
    "SELECT id, name, data, retry_limit, retry_delay, retry_backoff, dead_letter, state FROM pgboss.job ORDER BY created_on, id",
  );
  return rows;
}

/** Seed through the real writer, real pg-boss publisher, and real meta store. */
async function seedThroughIngest(
  ledgerUrl: string,
  queueUrl: string,
): Promise<Awaited<ReturnType<typeof seedLedger>>> {
  const publisher = createPgBossPublisher({ queueDatabaseUrl: queueUrl });
  const meta = createPrismaLedgerMetaStore(ledgerUrl);
  const outcomeWriter = createPrismaOutcomeWriter(ledgerUrl);
  try {
    return await seedLedger({
      ingest: createIngestService(createPrismaTransactionWriter(ledgerUrl), publisher),
      outcomes: createOutcomeService(outcomeWriter, publisher),
      meta,
      logger: { info() {}, error() {} },
    });
  } finally {
    await publisher.close();
    await outcomeWriter.close();
    await meta.close();
  }
}

/** The parts of a reset summary that must be identical across resets. */
function stableDataset(dataset: ResetDatasetSummary): Omit<ResetDatasetSummary, "seededAt"> {
  return {
    seed: dataset.seed,
    featureVersion: dataset.featureVersion,
    fingerprint: dataset.fingerprint,
    transactions: dataset.transactions,
    outcomes: dataset.outcomes,
    employees: dataset.employees,
    merchants: dataset.merchants,
    departments: dataset.departments,
    totalAmountCents: dataset.totalAmountCents,
    lastTransactionAt: dataset.lastTransactionAt,
  };
}

/**
 * The deterministic seed loader against a real ledger and queue.
 *
 * Every case builds the full 30,010-row dataset twice or more, so the timeout is
 * generous; the suite is skipped without both test URLs.
 */
describeWithQueue("deterministic ledger seed (Postgres ledger + queue)", () => {
  const databaseUrl = TEST_DATABASE_URL as string;
  const queueUrl = TEST_QUEUE_DATABASE_URL as string;

  let prisma: PrismaClient;
  let queue: Pool;

  /** Ledger tables the seed is allowed to touch, in `information_schema` order. */
  const LEDGER_TABLES = [
    "Department",
    "Employee",
    "LedgerMeta",
    "Merchant",
    "Transaction",
    "transaction_outcomes",
  ];

  async function truncateLedger(): Promise<void> {
    await truncateLedgerTables(prisma);
  }

  async function truncateQueue(): Promise<void> {
    await clearQueueJobs(queue);
  }

  /** Seed through the real writer, real pg-boss publisher, and real meta store. */
  async function runSeed(): Promise<Awaited<ReturnType<typeof seedLedger>>> {
    return seedThroughIngest(databaseUrl, queueUrl);
  }

  async function ledgerCounts(): Promise<{
    transactions: number;
    employees: number;
    merchants: number;
    departments: number;
    categories: number;
    totalAmountCents: number;
    storyTransactions: number;
  }> {
    const [transactions, employees, merchants, departments, storyTransactions, aggregate] =
      await Promise.all([
        prisma.transaction.count(),
        prisma.employee.count(),
        prisma.merchant.count(),
        prisma.department.count(),
        prisma.transaction.count({ where: { isStory: true } }),
        prisma.transaction.aggregate({ _sum: { amountCents: true } }),
      ]);
    const categories = await prisma.merchant.findMany({
      distinct: ["category"],
      select: { category: true },
    });
    return {
      transactions,
      employees,
      merchants,
      departments,
      categories: categories.length,
      totalAmountCents: aggregate._sum.amountCents ?? 0,
      storyTransactions,
    };
  }

  async function queueEvents(): Promise<QueueJobRow[]> {
    return queueJobRows(queue);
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

    queue = new Pool({ connectionString: queueUrl, max: 2 });
    await queue.query("SELECT 1");
  });

  beforeEach(async () => {
    await truncateLedger();
    await truncateQueue();
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await queue?.end();
  });

  it(
    "loads the documented dataset through the ingest path and stores the fingerprint",
    async () => {
      const result = await runSeed();

      expect(result.transactions).toBe(EXPECTED_TRANSACTIONS);
      expect(result.accepted).toBe(EXPECTED_TRANSACTIONS);
      expect(result.rejected).toBe(0);
      expect(result.eventsPublished).toBe(EXPECTED_TRANSACTIONS);
      expect(result.eventsFailed).toBe(0);
      expect(result.fingerprint).toBe(REFERENCE_FINGERPRINT);
      expect(result.fingerprintVerified).toBe(true);

      // Asserted straight from Postgres, not from the loader's own summary.
      expect(await ledgerCounts()).toEqual({
        transactions: 30_010,
        employees: 107,
        merchants: 207,
        departments: 8,
        categories: 9,
        totalAmountCents: EXPECTED_TOTAL_AMOUNT_CENTS,
        storyTransactions: 10,
      });

      const meta = await prisma.ledgerMeta.findUniqueOrThrow({ where: { id: "current" } });
      expect(meta).toMatchObject({
        seed: 1337,
        featureVersion: "features-v1",
        fingerprint: REFERENCE_FINGERPRINT,
        rowCount: 30_010,
      });
      expect(meta.lastTransactionAt?.toISOString()).toBe("2025-11-30T23:56:00.000Z");

      // The ledger owns transactions and master data only.
      const tables = await prisma.$queryRawUnsafe<{ table_name: string }[]>(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = 'public' AND table_name <> '_prisma_migrations'
          ORDER BY table_name`,
      );
      expect(tables.map((row) => row.table_name)).toEqual(LEDGER_TABLES);

      // One event per committed transaction, no duplicates, retries off.
      const jobs = await queueEvents();
      expect(jobs).toHaveLength(EXPECTED_TRANSACTIONS);
      expect(new Set(jobs.map((job) => job.data.transaction.id)).size).toBe(EXPECTED_TRANSACTIONS);
      expect(
        jobs.every(
          (job) =>
            job.name === TRANSACTION_CREATED_QUEUE &&
            job.retry_limit === 0 &&
            job.data.eventType === TRANSACTION_CREATED_EVENT_TYPE &&
            job.data.schemaVersion === TRANSACTION_CREATED_SCHEMA_VERSION,
        ),
      ).toBe(true);

      // The report-only risk-engine fields stay on the transaction event; the
      // outcome labels are observations and are not carried by it.
      const story = jobs.find((job) => job.data.transaction.id === "txn_story_near");
      expect(story?.data.transaction).toMatchObject({
        amountCents: 48_000,
        isStory: true,
        riskEngineVersion: "risk-engine-sim@1",
        riskScoreAsOf: "2025-11-18T14:00:00.000Z",
      });
      expect(story?.data.transaction).not.toHaveProperty("riskOutcome");
      expect(story?.data.transaction).not.toHaveProperty("labelMaturedAt");
    },
    600_000,
  );

  it(
    "is deterministic after a truncate: same rows, same fingerprint, same events",
    async () => {
      const first = await runSeed();
      expect(first.fingerprint).toBe(REFERENCE_FINGERPRINT);
      const firstRows = await prisma.transaction.findMany({
        orderBy: { id: "asc" },
        select: {
          id: true,
          employeeId: true,
          merchantId: true,
          amountCents: true,
          occurredAt: true,
          riskScore: true,
          riskEngineVersion: true,
          riskScoreAsOf: true,
        },
      });

      await truncateLedger();
      await truncateQueue();
      expect(await prisma.transaction.count()).toBe(0);

      const second = await runSeed();
      const secondRows = await prisma.transaction.findMany({
        orderBy: { id: "asc" },
        select: {
          id: true,
          employeeId: true,
          merchantId: true,
          amountCents: true,
          occurredAt: true,
          riskScore: true,
          riskEngineVersion: true,
          riskScoreAsOf: true,
        },
      });

      expect(second.fingerprint).toBe(first.fingerprint);
      expect(second.totalAmountCents).toBe(first.totalAmountCents);
      expect(secondRows).toEqual(firstRows);
      expect(await queueEvents()).toHaveLength(EXPECTED_TRANSACTIONS);
    },
    600_000,
  );
});

/** A port nothing listens on: connecting fails immediately with ECONNREFUSED. */
const UNREACHABLE_LEDGER_URL = "postgresql://verify:verify@127.0.0.1:1/ledger_verify";

/**
 * `GET /health` and `POST /admin/reset` against a real ledger and queue.
 *
 * The probe cases need nothing but the two databases; the reset cases build the
 * full 30,010-row dataset (twice in the idempotency case), so their timeouts are
 * generous.
 */
describeWithQueue("ledger health and reset (Postgres ledger + queue)", () => {
  const databaseUrl = TEST_DATABASE_URL as string;
  const queueUrl = TEST_QUEUE_DATABASE_URL as string;

  let prisma: PrismaClient;
  let queue: Pool;

  /** The real wiring: both stores from config, reset through the ingest path. */
  function buildApp(ledgerUrl: string, queueDatabaseUrl: string | undefined): FastifyInstance {
    return buildServer(
      { host: "127.0.0.1", port: 0, ledgerDatabaseUrl: ledgerUrl, queueDatabaseUrl },
      { logger: false },
    );
  }

  async function postBatch(app: FastifyInstance, rows: IngestTransactionRequest[]) {
    return app.inject({ method: "POST", url: "/transactions", payload: { transactions: rows } });
  }

  async function ledgerCounts(): Promise<{
    transactions: number;
    employees: number;
    merchants: number;
    departments: number;
    totalAmountCents: number;
  }> {
    const [transactions, employees, merchants, departments, aggregate] = await Promise.all([
      prisma.transaction.count(),
      prisma.employee.count(),
      prisma.merchant.count(),
      prisma.department.count(),
      prisma.transaction.aggregate({ _sum: { amountCents: true } }),
    ]);
    return {
      transactions,
      employees,
      merchants,
      departments,
      totalAmountCents: aggregate._sum.amountCents ?? 0,
    };
  }

  async function expectSeededBaseline(): Promise<void> {
    expect(await ledgerCounts()).toEqual({
      transactions: EXPECTED_TRANSACTIONS,
      employees: EXPECTED_EMPLOYEES,
      merchants: EXPECTED_MERCHANTS,
      departments: EXPECTED_DEPARTMENTS,
      totalAmountCents: EXPECTED_TOTAL_AMOUNT_CENTS,
    });

    const meta = await prisma.ledgerMeta.findUniqueOrThrow({ where: { id: "current" } });
    expect(meta).toMatchObject({
      seed: 1337,
      featureVersion: "features-v1",
      fingerprint: REFERENCE_FINGERPRINT,
      rowCount: EXPECTED_TRANSACTIONS,
    });
    expect(meta.lastTransactionAt?.toISOString()).toBe("2025-11-30T23:56:00.000Z");

    // One v1 event per seeded transaction, no duplicates, retries off.
    const jobs = await queueJobRows(queue);
    expect(jobs).toHaveLength(EXPECTED_TRANSACTIONS);
    expect(new Set(jobs.map((job) => job.data.transaction.id)).size).toBe(EXPECTED_TRANSACTIONS);
    expect(
      jobs.every(
        (job) =>
          job.name === TRANSACTION_CREATED_QUEUE &&
          job.retry_limit === 0 &&
          job.data.eventType === TRANSACTION_CREATED_EVENT_TYPE &&
          job.data.schemaVersion === TRANSACTION_CREATED_SCHEMA_VERSION,
      ),
    ).toBe(true);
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

    queue = new Pool({ connectionString: queueUrl, max: 2 });
    await queue.query("SELECT 1");
  });

  beforeEach(async () => {
    await truncateLedgerTables(prisma);
    await clearQueueJobs(queue);
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await queue?.end();
  });

  it("returns 200 with both stores up and the committed ledger totals", async () => {
    const app = buildApp(databaseUrl, queueUrl);
    try {
      const posted = await postBatch(app, [transaction("txn_health_a"), transaction("txn_health_b")]);
      expect(posted.statusCode).toBe(201);
      const outcome = await app.inject({
        method: "POST",
        url: "/transactions/txn_health_a/outcomes",
        payload: {
          source: "chargeback",
          outcome: "bad",
          riskType: "velocity",
          observedAt: "2025-04-14T10:32:00.000Z",
        },
      });
      expect(outcome.statusCode).toBe(201);

      const response = await app.inject({ method: "GET", url: "/health" });

      expect(response.statusCode).toBe(200);
      const body = response.json() as HealthBody;
      expect(body).toMatchObject({
        ok: true,
        service: "ledger",
        version: "0.1.0",
        database: "up",
        queue: "up",
      });
      // Two rows: one employee, one merchant, one department, 2 × 4,200 cents.
      // No seed yet, so the seed identity is null rather than invented.
      expect(body.dataset).toEqual({
        transactions: 2,
        outcomes: 1,
        employees: 1,
        merchants: 1,
        departments: 1,
        totalAmountCents: 8_400,
        seed: null,
        featureVersion: null,
        fingerprint: null,
        rowCount: null,
        seededAt: null,
        lastTransactionAt: null,
      });
      expect(body.stores.map((store) => [store.name, store.ok])).toEqual([
        ["ledger", true],
        ["queue", true],
      ]);
    } finally {
      await app.close();
    }
  });

  it("returns 503 when the queue store is unreachable", async () => {
    const app = buildApp(databaseUrl, UNREACHABLE_QUEUE_URL);
    try {
      const response = await app.inject({ method: "GET", url: "/health" });

      expect(response.statusCode).toBe(503);
      const body = response.json() as HealthBody;
      expect(body).toMatchObject({ ok: false, database: "up", queue: "down" });
      expect(body.error).toContain("queue store unavailable");
      expect(body.dataset).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("returns 503 when QUEUE_DATABASE_URL is not set at all", async () => {
    const app = buildApp(databaseUrl, undefined);
    try {
      const response = await app.inject({ method: "GET", url: "/health" });

      expect(response.statusCode).toBe(503);
      const body = response.json() as HealthBody;
      expect(body).toMatchObject({ ok: false, database: "up", queue: "down" });
      expect(body.error).toContain("queue store unavailable: QUEUE_DATABASE_URL is not set");
      expect(body.dataset).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("returns 503 when the ledger store is unreachable", async () => {
    const app = buildApp(UNREACHABLE_LEDGER_URL, queueUrl);
    try {
      const response = await app.inject({ method: "GET", url: "/health" });

      expect(response.statusCode).toBe(503);
      const body = response.json() as HealthBody;
      expect(body).toMatchObject({ ok: false, database: "down", queue: "up" });
      expect(body.error).toContain("ledger store unavailable");
      expect(body.dataset).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it(
    "restores the seeded baseline from a seeded state",
    async () => {
      const seeded = await seedThroughIngest(databaseUrl, queueUrl);
      expect(seeded.fingerprint).toBe(REFERENCE_FINGERPRINT);
      expect(await queueJobRows(queue)).toHaveLength(EXPECTED_TRANSACTIONS);

      const app = buildApp(databaseUrl, queueUrl);
      try {
        const response = await app.inject({ method: "POST", url: "/admin/reset" });

        expect(response.statusCode).toBe(200);
        const summary = response.json() as ResetSummary;
        expect(summary.ok).toBe(true);
        expect(summary.dataset).toEqual({
          seed: 1337,
          featureVersion: "features-v1",
          fingerprint: REFERENCE_FINGERPRINT,
          transactions: EXPECTED_TRANSACTIONS,
          outcomes: 0,
          employees: EXPECTED_EMPLOYEES,
          merchants: EXPECTED_MERCHANTS,
          departments: EXPECTED_DEPARTMENTS,
          totalAmountCents: EXPECTED_TOTAL_AMOUNT_CENTS,
          seededAt: expect.any(String),
          lastTransactionAt: "2025-11-30T23:56:00.000Z",
        });
        expect(summary.events).toEqual({
          purged: EXPECTED_TRANSACTIONS,
          outcomesPurged: 0,
          published: EXPECTED_TRANSACTIONS,
          failed: 0,
        });
        expect(summary.durationMs).toBeGreaterThanOrEqual(0);

        // Asserted straight from Postgres and the queue, not from the summary.
        await expectSeededBaseline();

        // Health agrees with the reset summary, seeded total spend included.
        const health = await app.inject({ method: "GET", url: "/health" });
        expect(health.statusCode).toBe(200);
        const body = health.json() as HealthBody;
        expect(body.ok).toBe(true);
        expect(body.dataset).toMatchObject({
          seed: 1337,
          featureVersion: "features-v1",
          fingerprint: REFERENCE_FINGERPRINT,
          transactions: EXPECTED_TRANSACTIONS,
          outcomes: 0,
          employees: EXPECTED_EMPLOYEES,
          merchants: EXPECTED_MERCHANTS,
          departments: EXPECTED_DEPARTMENTS,
          totalAmountCents: EXPECTED_TOTAL_AMOUNT_CENTS,
          rowCount: EXPECTED_TRANSACTIONS,
          lastTransactionAt: "2025-11-30T23:56:00.000Z",
        });
        expect(body.dataset?.seededAt).toBe(summary.dataset.seededAt);
      } finally {
        await app.close();
      }
    },
    900_000,
  );

  it(
    "is idempotent: a second reset reproduces the same baseline and one event per row",
    async () => {
      const app = buildApp(databaseUrl, queueUrl);
      try {
        const first = await app.inject({ method: "POST", url: "/admin/reset" });
        expect(first.statusCode).toBe(200);
        const firstSummary = first.json() as ResetSummary;
        expect(firstSummary.events).toEqual({
          purged: 0,
          outcomesPurged: 0,
          published: EXPECTED_TRANSACTIONS,
          failed: 0,
        });

        const second = await app.inject({ method: "POST", url: "/admin/reset" });
        expect(second.statusCode).toBe(200);
        const secondSummary = second.json() as ResetSummary;

        // Same deterministic state; `seededAt` is wall-clock and may differ.
        expect(stableDataset(secondSummary.dataset)).toEqual(stableDataset(firstSummary.dataset));
        // The second reset purged exactly the stream the first one published.
        expect(secondSummary.events).toEqual({
          purged: EXPECTED_TRANSACTIONS,
          outcomesPurged: 0,
          published: EXPECTED_TRANSACTIONS,
          failed: 0,
        });

        await expectSeededBaseline();
      } finally {
        await app.close();
      }
    },
    900_000,
  );
});

/**
 * `GET /master-data` against a real ledger (`manual-transaction`).
 *
 * The read must list the rows the intake validates against — so the builder's
 * payload cannot conflict by construction — and it must not write anything. The
 * rows are inserted directly instead of through the 30,010-row seed: this suite
 * is about the projection, and two master rows on each side prove it without
 * building the dataset.
 */
describeWithDatabase("ledger master data (Postgres)", () => {
  const databaseUrl = TEST_DATABASE_URL as string;

  let prisma: PrismaClient;
  let app: FastifyInstance;

  /** The real projection over the disposable ledger. */
  function buildMasterDataApp(ledgerUrl: string = databaseUrl): FastifyInstance {
    const server = Fastify({ logger: false });
    registerMasterDataRoutes(server, {
      store: createPrismaMasterDataStore(ledgerUrl),
    });
    return server;
  }

  async function counts(): Promise<{
    departments: number;
    employees: number;
    merchants: number;
    transactions: number;
  }> {
    const [departments, employees, merchants, transactions] = await Promise.all([
      prisma.department.count(),
      prisma.employee.count(),
      prisma.merchant.count(),
      prisma.transaction.count(),
    ]);
    return { departments, employees, merchants, transactions };
  }

  async function insertMasterData(): Promise<void> {
    await prisma.department.createMany({
      data: [
        { id: "dep_engineering", name: "Engineering" },
        { id: "dep_sales", name: "Sales" },
      ],
    });
    await prisma.employee.createMany({
      data: [
        {
          id: "emp_002",
          name: "Avery Chen",
          departmentId: "dep_sales",
          seniority: "IC",
          country: "GB",
        },
        {
          id: "emp_001",
          name: "Jordan Ellis",
          departmentId: "dep_engineering",
          seniority: "senior",
          country: "US",
        },
      ],
    });
    await prisma.merchant.createMany({
      data: [
        {
          id: "mer_002",
          name: "Acme Travel",
          category: "travel",
          country: "DE",
          approvedVendor: true,
        },
        {
          id: "mer_001",
          name: "Northwind Software",
          category: "software",
          country: "US",
          approvedVendor: false,
        },
      ],
    });
  }

  beforeAll(async () => {
    prisma = new PrismaClient({ datasourceUrl: databaseUrl });
    await prisma.$connect();
    try {
      await prisma.$queryRawUnsafe('SELECT 1 FROM "Department" LIMIT 1');
    } catch (error) {
      throw new Error(
        "LEDGER_TEST_DATABASE_URL does not have the ledger schema; run `LEDGER_DATABASE_URL=<url> npm run db:migrate --workspace apps/ledger` first",
        { cause: error },
      );
    }
  });

  beforeEach(async () => {
    await truncateLedgerTables(prisma);
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it("lists the master data ordered by name with the transaction-builder fields", async () => {
    await insertMasterData();
    app = buildMasterDataApp();
    try {
      const response = await app.inject({ method: "GET", url: "/master-data" });

      expect(response.statusCode).toBe(200);
      expect(response.json() as MasterData).toEqual({
        departments: [
          { id: "dep_engineering", name: "Engineering" },
          { id: "dep_sales", name: "Sales" },
        ],
        employees: [
          {
            id: "emp_002",
            name: "Avery Chen",
            departmentId: "dep_sales",
            departmentName: "Sales",
            seniority: "IC",
            country: "GB",
          },
          {
            id: "emp_001",
            name: "Jordan Ellis",
            departmentId: "dep_engineering",
            departmentName: "Engineering",
            seniority: "senior",
            country: "US",
          },
        ],
        merchants: [
          {
            id: "mer_002",
            name: "Acme Travel",
            category: "travel",
            country: "DE",
            approvedVendor: true,
          },
          {
            id: "mer_001",
            name: "Northwind Software",
            category: "software",
            country: "US",
            approvedVendor: false,
          },
        ],
      });
    } finally {
      await app.close();
    }
  });

  it("is read-only: the read changes no row", async () => {
    await insertMasterData();
    const before = await counts();
    app = buildMasterDataApp();
    try {
      expect((await app.inject({ method: "GET", url: "/master-data" })).statusCode).toBe(200);
      expect((await app.inject({ method: "GET", url: "/master-data" })).statusCode).toBe(200);
    } finally {
      await app.close();
    }

    expect(await counts()).toEqual(before);
    expect(before).toEqual({ departments: 2, employees: 2, merchants: 2, transactions: 0 });
  });

  it("reads the live rows: a direct update is visible on the next read", async () => {
    await insertMasterData();
    app = buildMasterDataApp();
    try {
      await prisma.merchant.update({
        where: { id: "mer_001" },
        data: { approvedVendor: true },
      });

      const response = await app.inject({ method: "GET", url: "/master-data" });
      expect(response.statusCode).toBe(200);
      const body = response.json() as MasterData;
      const merchant = body.merchants.find((row) => row.id === "mer_001");
      expect(merchant?.approvedVendor).toBe(true);
    } finally {
      await app.close();
    }
  });

  it("answers empty lists for an empty ledger", async () => {
    app = buildMasterDataApp();
    try {
      const response = await app.inject({ method: "GET", url: "/master-data" });
      expect(response.statusCode).toBe(200);
      expect(response.json() as MasterData).toEqual({
        departments: [],
        employees: [],
        merchants: [],
      });
    } finally {
      await app.close();
    }
  });

  it("answers 503 with the stable envelope when the ledger is unreachable", async () => {
    app = buildMasterDataApp(UNREACHABLE_LEDGER_URL);
    try {
      const response = await app.inject({ method: "GET", url: "/master-data" });

      expect(response.statusCode).toBe(503);
      const error = (response.json() as ErrorEnvelope).error;
      expect(error.code).toBe("STORE_UNAVAILABLE");
      expect(error.message).toContain("ledger store unavailable");
    } finally {
      await app.close();
    }
  });

  it("is registered on the built server next to intake and health", async () => {
    await insertMasterData();
    const server = buildServer(
      { host: "127.0.0.1", port: 0, ledgerDatabaseUrl: databaseUrl, queueDatabaseUrl: undefined },
      { logger: false },
    );
    try {
      const response = await server.inject({ method: "GET", url: "/master-data" });
      expect(response.statusCode).toBe(200);
      expect((response.json() as MasterData).employees).toHaveLength(2);
    } finally {
      await server.close();
    }
  });
});
