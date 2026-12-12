import Fastify, { type FastifyInstance, type LightMyRequestResponse } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import type { LedgerTotals } from "../ledger-store.js";
import { createPostgresStore, type Store, type StoreStatus } from "../stores.js";
import {
  LEDGER_STORE_NAME,
  QUEUE_STORE_NAME,
  registerHealthRoutes,
  type HealthBody,
} from "./routes.js";

const FINGERPRINT = "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb";

const SEEDED_TOTALS: LedgerTotals = {
  transactions: 30_010,
  outcomes: 5_400,
  employees: 107,
  merchants: 207,
  departments: 8,
  totalAmountCents: 464_058_200,
  seed: 1337,
  featureVersion: "features-v1",
  fingerprint: FINGERPRINT,
  rowCount: 30_010,
  seededAt: new Date("2026-01-02T03:04:05.000Z"),
  lastTransactionAt: new Date("2025-11-30T23:56:00.000Z"),
};

const EMPTY_TOTALS: LedgerTotals = {
  transactions: 0,
  outcomes: 0,
  employees: 0,
  merchants: 0,
  departments: 0,
  totalAmountCents: 0,
  seed: null,
  featureVersion: null,
  fingerprint: null,
  rowCount: null,
  seededAt: null,
  lastTransactionAt: null,
};

interface FakeStoreOptions {
  ok: boolean;
  error?: string;
}

function fakeStore(
  name: string,
  envVar: string,
  options: FakeStoreOptions = { ok: true },
): Store {
  return {
    name,
    envVar,
    async check(): Promise<StoreStatus> {
      return options.ok
        ? { name, envVar, ok: true, latencyMs: 2 }
        : { name, envVar, ok: false, latencyMs: 1, error: options.error ?? "connection refused" };
    },
    async close(): Promise<void> {},
  };
}

interface FakeTotals {
  reader: { totals(): Promise<LedgerTotals> };
  reads: number;
}

function fakeTotals(result: LedgerTotals | Error = SEEDED_TOTALS): FakeTotals {
  const fake: FakeTotals = {
    reads: 0,
    reader: {
      async totals(): Promise<LedgerTotals> {
        fake.reads += 1;
        if (result instanceof Error) {
          throw result;
        }
        return result;
      },
    },
  };
  return fake;
}

const apps: FastifyInstance[] = [];

function buildApp(stores: readonly Store[], totals: FakeTotals): FastifyInstance {
  const app = Fastify({ logger: false });
  registerHealthRoutes(app, {
    service: "ledger",
    version: "0.1.0",
    stores,
    ledger: totals.reader,
  });
  apps.push(app);
  return app;
}

function ledgerUp(): Store {
  return fakeStore(LEDGER_STORE_NAME, "LEDGER_DATABASE_URL");
}

function queueUp(): Store {
  return fakeStore(QUEUE_STORE_NAME, "QUEUE_DATABASE_URL");
}

async function health(app: FastifyInstance): Promise<LightMyRequestResponse> {
  return app.inject({ method: "GET", url: "/health" });
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe("GET /health", () => {
  it("returns 200 with both store statuses and the seeded totals", async () => {
    const totals = fakeTotals();
    const response = await health(buildApp([ledgerUp(), queueUp()], totals));

    expect(response.statusCode).toBe(200);
    expect(response.json() as HealthBody).toEqual({
      ok: true,
      service: "ledger",
      version: "0.1.0",
      database: "up",
      queue: "up",
      dataset: {
        transactions: 30_010,
        outcomes: 5_400,
        employees: 107,
        merchants: 207,
        departments: 8,
        totalAmountCents: 464_058_200,
        seed: 1337,
        featureVersion: "features-v1",
        fingerprint: FINGERPRINT,
        rowCount: 30_010,
        seededAt: "2026-01-02T03:04:05.000Z",
        lastTransactionAt: "2025-11-30T23:56:00.000Z",
      },
      stores: [
        { name: LEDGER_STORE_NAME, envVar: "LEDGER_DATABASE_URL", ok: true, latencyMs: 2 },
        { name: QUEUE_STORE_NAME, envVar: "QUEUE_DATABASE_URL", ok: true, latencyMs: 2 },
      ],
    });
    expect(totals.reads).toBe(1);
  });

  it("reports an empty ledger as a healthy service with zero totals", async () => {
    const response = await health(buildApp([ledgerUp(), queueUp()], fakeTotals(EMPTY_TOTALS)));

    expect(response.statusCode).toBe(200);
    const body = response.json() as HealthBody;
    expect(body.ok).toBe(true);
    expect(body.dataset).toEqual({
      transactions: 0,
      outcomes: 0,
      employees: 0,
      merchants: 0,
      departments: 0,
      totalAmountCents: 0,
      seed: null,
      featureVersion: null,
      fingerprint: null,
      rowCount: null,
      seededAt: null,
      lastTransactionAt: null,
    });
  });

  it("returns 503 and skips the totals when the ledger store is down", async () => {
    const totals = fakeTotals();
    const response = await health(
      buildApp(
        [
          fakeStore(LEDGER_STORE_NAME, "LEDGER_DATABASE_URL", {
            ok: false,
            error: "connect ECONNREFUSED",
          }),
          queueUp(),
        ],
        totals,
      ),
    );

    expect(response.statusCode).toBe(503);
    const body = response.json() as HealthBody;
    expect(body).toMatchObject({ ok: false, database: "down", queue: "up" });
    expect(body.error).toContain("ledger store unavailable: connect ECONNREFUSED");
    expect(body.dataset).toBeUndefined();
    expect(totals.reads).toBe(0);
  });

  it("returns 503 when the queue store is unreachable", async () => {
    const totals = fakeTotals();
    const response = await health(
      buildApp(
        [
          ledgerUp(),
          fakeStore(QUEUE_STORE_NAME, "QUEUE_DATABASE_URL", {
            ok: false,
            error: "connect ECONNREFUSED",
          }),
        ],
        totals,
      ),
    );

    expect(response.statusCode).toBe(503);
    const body = response.json() as HealthBody;
    expect(body).toMatchObject({ ok: false, database: "up", queue: "down" });
    expect(body.error).toContain("queue store unavailable: connect ECONNREFUSED");
    expect(body.dataset).toBeUndefined();
    expect(totals.reads).toBe(0);
  });

  it("never reports a healthy queue when QUEUE_DATABASE_URL is missing", async () => {
    // The real probe: no URL is a down store, not a skipped one.
    const response = await health(
      buildApp(
        [ledgerUp(), createPostgresStore(QUEUE_STORE_NAME, "QUEUE_DATABASE_URL", undefined)],
        fakeTotals(),
      ),
    );

    expect(response.statusCode).toBe(503);
    const body = response.json() as HealthBody;
    expect(body.ok).toBe(false);
    expect(body.queue).toBe("down");
    expect(body.error).toContain("queue store unavailable: QUEUE_DATABASE_URL is not set");
    expect(body.dataset).toBeUndefined();
  });

  it("returns 503 when the totals query fails even though the probe passed", async () => {
    const response = await health(
      buildApp([ledgerUp(), queueUp()], fakeTotals(new Error("permission denied for table Transaction"))),
    );

    expect(response.statusCode).toBe(503);
    const body = response.json() as HealthBody;
    expect(body).toMatchObject({ ok: false, database: "down", queue: "up" });
    expect(body.error).toContain("ledger store unavailable: permission denied");
    expect(body.dataset).toBeUndefined();
  });

  it("reports both failures in one error message", async () => {
    const response = await health(
      buildApp(
        [
          fakeStore(LEDGER_STORE_NAME, "LEDGER_DATABASE_URL", { ok: false, error: "ledger down" }),
          fakeStore(QUEUE_STORE_NAME, "QUEUE_DATABASE_URL", { ok: false, error: "queue down" }),
        ],
        fakeTotals(),
      ),
    );

    expect(response.statusCode).toBe(503);
    const body = response.json() as HealthBody;
    expect(body).toMatchObject({ ok: false, database: "down", queue: "down" });
    expect(body.error).toBe(
      "ledger store unavailable: ledger down; queue store unavailable: queue down",
    );
  });
});
