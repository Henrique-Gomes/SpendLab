/**
 * `GET /health` contract (task 4.5).
 *
 * The route is exercised with fake stores, a fake analytics stats reader, and a
 * fake ledger client, so every branch is deterministic and no database is
 * needed: 200 with the dataset metadata/watermark/feature-row count/ledger
 * totals/lag, 503 for each of simopt's own stores, and 200 with an unknown
 * ledger when the peer service cannot be read.
 */

import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import type { AnalyticsStats } from "../analytics/stats.js";
import type { LedgerRead } from "../ledger/client.js";
import { createPostgresStore, type Store, type StoreStatus } from "../stores.js";
import {
  CONTROL_STORE_NAME,
  QUEUE_STORE_NAME,
  registerHealthRoutes,
  type HealthBody,
} from "./routes.js";

const DATASET: NonNullable<AnalyticsStats["dataset"]> = {
  featureVersion: "features-v1",
  fingerprint: "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb",
  seed: 1337,
  rowCount: 30_010,
  lastTransactionAt: "2025-11-30T23:56:00.000Z",
  labelAsOf: "2026-02-28T00:00:00.000Z",
  riskEngineVersion: "risk-engine-sim@1",
  calibration: null,
  updatedAt: "2026-01-02T03:04:05.000Z",
};

const STATS: AnalyticsStats = {
  featureRows: 30_010,
  outcomeRows: 0,
  dataset: DATASET,
  ingest: {
    lastProcessedEventAt: "2025-11-30T23:56:01.000Z",
    processedEventCount: 30_010,
    lastEventId: "event-last",
    updatedAt: "2026-01-02T03:04:05.000Z",
  },
  outcomeIngest: {
    lastProcessedEventAt: null,
    processedEventCount: 0,
    lastEventId: null,
    updatedAt: null,
  },
  transactions: {
    count: 30_010,
    amountCents: 464_058_200,
    firstAt: "2025-01-02T08:00:00.000Z",
    lastAt: "2025-11-30T23:56:00.000Z",
    stories: 10,
  },
};

const LEDGER_UP: LedgerRead = {
  status: "up",
  totals: {
    transactions: 30_010,
    outcomes: 0,
    employees: 107,
    merchants: 207,
    departments: 8,
    totalAmountCents: 464_058_200,
    seed: 1337,
    featureVersion: "features-v1",
    fingerprint: DATASET.fingerprint,
    rowCount: 30_010,
    seededAt: "2026-01-02T03:04:05.000Z",
    lastTransactionAt: "2025-11-30T23:56:00.000Z",
  },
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

interface FakeStats {
  reader: { read(): Promise<AnalyticsStats> };
  reads: number;
}

function fakeStats(result: AnalyticsStats | Error = STATS): FakeStats {
  const fake: FakeStats = {
    reads: 0,
    reader: {
      async read(): Promise<AnalyticsStats> {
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

function fakeLedger(result: LedgerRead = LEDGER_UP): { ledger: { read(): Promise<LedgerRead> }; reads: number } {
  const fake = {
    reads: 0,
    ledger: {
      async read(): Promise<LedgerRead> {
        fake.reads += 1;
        return result;
      },
    },
  };
  return fake;
}

/** The three probes, in the order the server registers them. */
function stores(
  overrides: Partial<Record<"control" | "analytics" | "queue", FakeStoreOptions>> = {},
): Store[] {
  return [
    fakeStore(CONTROL_STORE_NAME, "CONTROL_DATABASE_URL", overrides.control),
    fakeStore("analytics", "CLICKHOUSE_URL", overrides.analytics),
    fakeStore(QUEUE_STORE_NAME, "QUEUE_DATABASE_URL", overrides.queue),
  ];
}

const apps: FastifyInstance[] = [];

function buildApp(
  options: {
    stores?: Store[];
    stats?: FakeStats;
    ledger?: ReturnType<typeof fakeLedger>;
  } = {},
): FastifyInstance {
  const app = Fastify({ logger: false });
  registerHealthRoutes(app, {
    service: "simopt",
    version: "0.1.0",
    stores: options.stores ?? stores(),
    stats: (options.stats ?? fakeStats()).reader,
    ledger: (options.ledger ?? fakeLedger()).ledger,
  });
  apps.push(app);
  return app;
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe("GET /health", () => {
  it("reports 200 with the store statuses, dataset metadata, watermark, feature rows, ledger totals, and lag", async () => {
    const app = buildApp();

    const response = await app.inject({ method: "GET", url: "/health" });

    expect(response.statusCode).toBe(200);
    const body = response.json() as HealthBody;
    expect(body).toMatchObject({
      ok: true,
      service: "simopt",
      version: "0.1.0",
      control: "up",
      analytics: "up",
      queue: "up",
    });
    expect(body.stores.map((store) => [store.name, store.ok])).toEqual([
      ["control", true],
      ["analytics", true],
      ["queue", true],
    ]);
    expect(body.dataset).toEqual(DATASET);
    expect(body.ingest).toEqual(STATS.ingest);
    expect(body.featureRows).toBe(30_010);
    expect(body.ledger).toMatchObject({
      status: "up",
      transactions: 30_010,
      totalAmountCents: 464_058_200,
    });
    expect(body.lag).toBe(0);
    expect(body.error).toBeUndefined();
  });

  it("reports positive lag while analytics is behind the ledger", async () => {
    const app = buildApp({
      stats: fakeStats({ ...STATS, featureRows: 29_990, transactions: { ...STATS.transactions, count: 29_990 } }),
    });

    const response = await app.inject({ method: "GET", url: "/health" });

    expect(response.statusCode).toBe(200);
    const body = response.json() as HealthBody;
    expect(body.featureRows).toBe(29_990);
    expect(body.lag).toBe(20);
  });

  it.each([
    ["control", CONTROL_STORE_NAME],
    ["analytics", "analytics"],
    ["queue", QUEUE_STORE_NAME],
  ] as const)("returns 503 when the %s store is down", async (key, name) => {
    const stats = fakeStats();
    const ledger = fakeLedger();
    const app = buildApp({
      stores: stores({ [key]: { ok: false, error: `${name} exploded` } }),
      stats,
      ledger,
    });

    const response = await app.inject({ method: "GET", url: "/health" });

    expect(response.statusCode).toBe(503);
    const body = response.json() as HealthBody;
    expect(body.ok).toBe(false);
    expect(body.error).toContain(`${name} store unavailable: ${name} exploded`);
    expect(body[key]).toBe("down");
    // A dead store short-circuits the reads: no analytics or ledger round trip.
    expect(stats.reads).toBe(0);
    expect(ledger.reads).toBe(0);
    // The pipeline state is not reported on a failure response.
    expect(body.dataset).toBeUndefined();
    expect(body.ingest).toBeUndefined();
    expect(body.featureRows).toBeUndefined();
    expect(body.ledger).toBeUndefined();
    expect(body.lag).toBeUndefined();
  });

  it("returns 503 when the analytics reads fail after the probe passed", async () => {
    const app = buildApp({ stats: fakeStats(new Error('relation "PolicyFeatureRow" does not exist')) });

    const response = await app.inject({ method: "GET", url: "/health" });

    expect(response.statusCode).toBe(503);
    const body = response.json() as HealthBody;
    expect(body.ok).toBe(false);
    expect(body.analytics).toBe("down");
    expect(body.error).toBe(
      'analytics store unavailable: relation "PolicyFeatureRow" does not exist',
    );
  });

  it("stays 200 and reports the ledger as unknown with null lag when the ledger is unreachable", async () => {
    const app = buildApp({
      ledger: fakeLedger({ status: "unknown", error: "LEDGER_URL is not set" }),
    });

    const response = await app.inject({ method: "GET", url: "/health" });

    // The ledger is a peer, not one of simopt's stores: its outage must not make
    // the container unhealthy.
    expect(response.statusCode).toBe(200);
    const body = response.json() as HealthBody;
    expect(body.ok).toBe(true);
    expect(body.control).toBe("up");
    expect(body.analytics).toBe("up");
    expect(body.queue).toBe("up");
    expect(body.ledger).toMatchObject({ status: "unknown", transactions: null, error: "LEDGER_URL is not set" });
    expect(body.lag).toBeNull();
    // The analytics state is still fully reported.
    expect(body.featureRows).toBe(30_010);
    expect(body.dataset).toEqual(DATASET);
  });

  it("reports an empty analytics store as healthy with a null dataset and full lag", async () => {
    const empty: AnalyticsStats = {
      featureRows: 0,
      outcomeRows: 0,
      dataset: null,
      ingest: { lastProcessedEventAt: null, processedEventCount: 0, lastEventId: null, updatedAt: null },
      outcomeIngest: { lastProcessedEventAt: null, processedEventCount: 0, lastEventId: null, updatedAt: null },
      transactions: { count: 0, amountCents: 0, firstAt: null, lastAt: null, stories: 0 },
    };
    const app = buildApp({ stats: fakeStats(empty) });

    const response = await app.inject({ method: "GET", url: "/health" });

    expect(response.statusCode).toBe(200);
    const body = response.json() as HealthBody;
    expect(body.dataset).toBeNull();
    expect(body.featureRows).toBe(0);
    expect(body.lag).toBe(30_010);
  });

  it("reports the ClickHouse probe as the analytics store detail", async () => {
    const app = buildApp();

    const response = await app.inject({ method: "GET", url: "/health" });

    expect(response.statusCode).toBe(200);
    const body = response.json() as HealthBody;
    expect(body.ok).toBe(true);
    // The analytics store is ClickHouse: the same probe is reported under both
    // keys, so an operator sees which backend answered.
    expect(body.clickhouse).toMatchObject({
      name: "analytics",
      envVar: "CLICKHOUSE_URL",
      ok: true,
    });
    expect(body.stores.map((store) => store.name)).toEqual(["control", "analytics", "queue"]);
  });

  it("returns 503 when the ClickHouse analytics store is unreachable", async () => {
    const stats = fakeStats();
    const ledger = fakeLedger();
    const app = buildApp({
      stores: stores({
        analytics: { ok: false, error: "connect ECONNREFUSED 127.0.0.1:8123" },
      }),
      stats,
      ledger,
    });

    const response = await app.inject({ method: "GET", url: "/health" });

    // ClickHouse is a required store since task 2.3: an outage is a 503, not an
    // advisory note.
    expect(response.statusCode).toBe(503);
    const body = response.json() as HealthBody;
    expect(body.ok).toBe(false);
    expect(body.analytics).toBe("down");
    expect(body.clickhouse?.ok).toBe(false);
    expect(body.error).toContain("analytics store unavailable: connect ECONNREFUSED");
    expect(stats.reads).toBe(0);
    expect(ledger.reads).toBe(0);
  });

  it("keeps the ClickHouse detail on a 200", async () => {
    const app = buildApp();

    const body = (await app.inject({ method: "GET", url: "/health" })).json() as HealthBody;

    expect(body.clickhouse).toBeDefined();
    expect(body.clickhouse?.envVar).toBe("CLICKHOUSE_URL");
  });

  it("reports every store down with 503 when no URL is configured", async () => {
    // The real store probe, not a fake: an unset URL must read as down.
    const app = buildApp({
      stores: [
        createPostgresStore(CONTROL_STORE_NAME, "CONTROL_DATABASE_URL", undefined),
        createPostgresStore("analytics", "CLICKHOUSE_URL", undefined),
        createPostgresStore(QUEUE_STORE_NAME, "QUEUE_DATABASE_URL", undefined),
      ],
    });

    const response = await app.inject({ method: "GET", url: "/health" });

    expect(response.statusCode).toBe(503);
    const body = response.json() as HealthBody;
    expect(body.stores.map((store) => [store.name, store.ok])).toEqual([
      ["control", false],
      ["analytics", false],
      ["queue", false],
    ]);
    expect(body.error).toContain("control store unavailable: CONTROL_DATABASE_URL is not set");
    expect(body.error).toContain("queue store unavailable: QUEUE_DATABASE_URL is not set");
  });
});
