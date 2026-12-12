/**
 * `GET /api/data/summary` contract (task 4.5, dataset extras in task 5.2a).
 *
 * The read model the data screen consumes: analytics counts/amount/window/story
 * count, the `FeatureMeta` dataset metadata, the label coverage, the dashboard's
 * story sample, the `IngestState` watermark and processed count, the ledger
 * totals, and lag — plus the stable error envelope and the "unknown ledger is not
 * an outage" rule.
 */

import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import type { AnalyticsStats, DatasetExtras } from "../analytics/stats.js";
import type { LedgerRead } from "../ledger/client.js";
import {
  DATA_SUMMARY_PATH,
  registerDataRoutes,
  type DataSummaryBody,
} from "./routes.js";
import type { ErrorEnvelope } from "../http/errors.js";
import type { ActivePolicySummary } from "../policies/types.js";

const DATASET: NonNullable<AnalyticsStats["dataset"]> = {
  featureVersion: "features-v1",
  fingerprint: "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb",
  seed: 1337,
  rowCount: 30_010,
  lastTransactionAt: "2025-11-30T23:56:00.000Z",
  labelAsOf: "2026-02-28T23:59:59.999Z",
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

const EXTRAS: DatasetExtras = {
  labels: {
    labelAsOf: "2026-02-28T23:59:59.999Z",
    labeledRows: 30_010,
    unknownRows: 0,
    coverage: 1,
  },
  stories: [
    {
      transactionId: "txn_story_1",
      occurredAt: "2025-11-30T23:56:00.000Z",
      employeeName: "Ada Lovelace",
      merchantName: "Northwind Software",
      merchantCategory: "software",
      amountCents: 48_000,
      riskOutcome: "bad",
      riskType: "near_cap",
      outcomeSource: "chargeback",
      labelMaturedAt: "2026-02-28T23:56:00.000Z",
      riskScore: 71,
    },
  ],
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

const LEDGER_UNKNOWN: LedgerRead = {
  status: "unknown",
  error: "LEDGER_URL is not set",
};

const POLICY: ActivePolicySummary = {
  id: "pol_corp_spend",
  name: "Corporate spend policy",
  activeVersion: {
    id: "pv_baseline",
    version: 1,
    name: "Baseline",
    description: "Baseline policy for corporate spend.",
    status: "active",
    metrics: { reviewRate: 0.579 },
    configHash: "8f2c0d",
  },
};

interface FakePolicies {
  reader: { activeSummary(): Promise<ActivePolicySummary | null> };
  reads: number;
}

function fakePolicies(result: ActivePolicySummary | null | Error = POLICY): FakePolicies {
  const fake: FakePolicies = {
    reads: 0,
    reader: {
      async activeSummary(): Promise<ActivePolicySummary | null> {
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

interface FakeStats {
  reader: {
    read(): Promise<AnalyticsStats>;
    readExtras(): Promise<DatasetExtras>;
  };
  reads: number;
  extrasReads: number;
}

function fakeStats(
  result: AnalyticsStats | Error = STATS,
  extras: DatasetExtras | Error = EXTRAS,
): FakeStats {
  const fake: FakeStats = {
    reads: 0,
    extrasReads: 0,
    reader: {
      async read(): Promise<AnalyticsStats> {
        fake.reads += 1;
        if (result instanceof Error) {
          throw result;
        }
        return result;
      },
      async readExtras(): Promise<DatasetExtras> {
        fake.extrasReads += 1;
        if (extras instanceof Error) {
          throw extras;
        }
        return extras;
      },
    },
  };
  return fake;
}

interface FakeLedger {
  ledger: { read(): Promise<LedgerRead> };
  reads: number;
}

function fakeLedger(result: LedgerRead | Error = LEDGER_UP): FakeLedger {
  const fake: FakeLedger = {
    reads: 0,
    ledger: {
      async read(): Promise<LedgerRead> {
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

function buildApp(
  stats = fakeStats(),
  ledger = fakeLedger(),
  policies = fakePolicies(),
): FastifyInstance {
  const app = Fastify({ logger: false });
  registerDataRoutes(app, {
    stats: stats.reader,
    ledger: ledger.ledger,
    policies: policies.reader,
  });
  apps.push(app);
  return app;
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe("GET /api/data/summary", () => {
  it("reports the analytics totals, dataset metadata, watermark, ledger totals, and zero lag after a drain", async () => {
    const app = buildApp();

    const response = await app.inject({ method: "GET", url: DATA_SUMMARY_PATH });

    expect(response.statusCode).toBe(200);
    const body = response.json() as DataSummaryBody;
    expect(body).toEqual({
      dataset: DATASET,
      labels: EXTRAS.labels,
      stories: EXTRAS.stories,
      policy: POLICY,
      transactions: {
        count: 30_010,
        amountCents: 464_058_200,
        firstAt: "2025-01-02T08:00:00.000Z",
        lastAt: "2025-11-30T23:56:00.000Z",
        stories: 10,
      },
      featureRows: 30_010,
      outcomeRows: 0,
      ingest: STATS.ingest,
      outcomeIngest: STATS.outcomeIngest,
      ledger: {
        status: "up",
        transactions: 30_010,
        outcomes: 0,
        employees: 107,
        merchants: 207,
        departments: 8,
        totalAmountCents: 464_058_200,
        lastTransactionAt: "2025-11-30T23:56:00.000Z",
        seed: 1337,
        featureVersion: "features-v1",
        fingerprint: DATASET.fingerprint,
        rowCount: 30_010,
        seededAt: "2026-01-02T03:04:05.000Z",
      },
      lag: 0,
      outcomeLag: 0,
    });
  });

  it("reports positive lag while published events are undrained", async () => {
    const app = buildApp(
      fakeStats({
        featureRows: 2,
        outcomeRows: 0,
        dataset: { ...DATASET, rowCount: 2 },
        ingest: { ...STATS.ingest, processedEventCount: 2 },
        outcomeIngest: STATS.outcomeIngest,
        transactions: { ...STATS.transactions, count: 2 },
      }),
      fakeLedger({ ...LEDGER_UP, totals: { ...LEDGER_UP.totals, transactions: 5 } }),
    );

    const response = await app.inject({ method: "GET", url: DATA_SUMMARY_PATH });

    expect(response.statusCode).toBe(200);
    const body = response.json() as DataSummaryBody;
    expect(body.transactions.count).toBe(2);
    expect(body.featureRows).toBe(2);
    expect(body.ingest.processedEventCount).toBe(2);
    expect(body.ledger.transactions).toBe(5);
    expect(body.lag).toBe(3);
  });

  it("reports an empty sandbox without failing", async () => {
    const empty: AnalyticsStats = {
      featureRows: 0,
      outcomeRows: 0,
      dataset: null,
      ingest: { lastProcessedEventAt: null, processedEventCount: 0, lastEventId: null, updatedAt: null },
      outcomeIngest: { lastProcessedEventAt: null, processedEventCount: 0, lastEventId: null, updatedAt: null },
      transactions: { count: 0, amountCents: 0, firstAt: null, lastAt: null, stories: 0 },
    };
    const app = buildApp(
      fakeStats(empty, { labels: null, stories: [] }),
      fakeLedger({ status: "up", totals: { ...LEDGER_UP.totals, transactions: 0, totalAmountCents: 0, seed: null, featureVersion: null, fingerprint: null, rowCount: null, seededAt: null, lastTransactionAt: null } }),
    );

    const response = await app.inject({ method: "GET", url: DATA_SUMMARY_PATH });

    expect(response.statusCode).toBe(200);
    const body = response.json() as DataSummaryBody;
    expect(body.dataset).toBeNull();
    expect(body.labels).toBeNull();
    expect(body.stories).toEqual([]);
    expect(body.policy).toEqual(POLICY);
    expect(body.transactions).toEqual({ count: 0, amountCents: 0, firstAt: null, lastAt: null, stories: 0 });
    expect(body.lag).toBe(0);
  });

  it("reports partial label coverage and the story sample next to the pipeline state", async () => {
    const extras: DatasetExtras = {
      labels: {
        labelAsOf: "2026-02-28T23:59:59.999Z",
        labeledRows: 29_940,
        unknownRows: 70,
        coverage: 29_940 / 30_010,
      },
      stories: EXTRAS.stories,
    };
    const stats = fakeStats(STATS, extras);
    const app = buildApp(stats, fakeLedger());

    const response = await app.inject({ method: "GET", url: DATA_SUMMARY_PATH });

    expect(response.statusCode).toBe(200);
    const body = response.json() as DataSummaryBody;
    expect(body.labels).toEqual(extras.labels);
    expect(body.labels?.coverage).toBeLessThan(1);
    expect(body.stories).toEqual(EXTRAS.stories);
    expect(body.featureRows).toBe(30_010);
    expect(stats.reads).toBe(1);
    expect(stats.extrasReads).toBe(1);
  });

  it("returns 503 when the dataset extras cannot be read", async () => {
    const ledger = fakeLedger();
    const policies = fakePolicies();
    const app = buildApp(
      fakeStats(STATS, new Error("CLICKHOUSE_URL is not set")),
      ledger,
      policies,
    );

    const response = await app.inject({ method: "GET", url: DATA_SUMMARY_PATH });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      error: {
        code: "STORE_UNAVAILABLE",
        message: "analytics store unavailable: CLICKHOUSE_URL is not set",
      },
    } satisfies ErrorEnvelope);
    expect(ledger.reads).toBe(0);
    expect(policies.reads).toBe(0);
  });

  it("reports no policy when the control store holds none", async () => {
    const app = buildApp(fakeStats(), fakeLedger(), fakePolicies(null));

    const response = await app.inject({ method: "GET", url: DATA_SUMMARY_PATH });

    expect(response.statusCode).toBe(200);
    const body = response.json() as DataSummaryBody;
    expect(body.policy).toBeNull();
    expect(body.featureRows).toBe(30_010);
  });

  it("reports the ledger as unknown with null lag and no error status", async () => {
    const app = buildApp(fakeStats(), fakeLedger(LEDGER_UNKNOWN));

    const response = await app.inject({ method: "GET", url: DATA_SUMMARY_PATH });

    expect(response.statusCode).toBe(200);
    const body = response.json() as DataSummaryBody;
    expect(body.ledger.status).toBe("unknown");
    expect(body.ledger.transactions).toBeNull();
    expect(body.ledger.error).toBe("LEDGER_URL is not set");
    expect(body.lag).toBeNull();
    // The analytics half of the summary is unaffected.
    expect(body.featureRows).toBe(30_010);
    expect(body.transactions.count).toBe(30_010);
  });

  it("returns 503 with the stable envelope when the analytics store cannot be read", async () => {
    const ledger = fakeLedger();
    const policies = fakePolicies();
    const app = buildApp(fakeStats(new Error("CLICKHOUSE_URL is not set")), ledger, policies);

    const response = await app.inject({ method: "GET", url: DATA_SUMMARY_PATH });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      error: {
        code: "STORE_UNAVAILABLE",
        message: "analytics store unavailable: CLICKHOUSE_URL is not set",
      },
    } satisfies ErrorEnvelope);
    // Nothing is reported that the store did not answer for.
    expect(ledger.reads).toBe(0);
    expect(policies.reads).toBe(0);
  });

  it("returns 503 with the stable envelope when the control store cannot be read", async () => {
    const ledger = fakeLedger();
    const app = buildApp(
      fakeStats(),
      ledger,
      fakePolicies(new Error("CONTROL_DATABASE_URL is not set")),
    );

    const response = await app.inject({ method: "GET", url: DATA_SUMMARY_PATH });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      error: {
        code: "STORE_UNAVAILABLE",
        message: "control store unavailable: CONTROL_DATABASE_URL is not set",
      },
    } satisfies ErrorEnvelope);
    expect(ledger.reads).toBe(0);
  });

  it("returns 500 with the stable envelope for an unexpected failure", async () => {
    const app = buildApp(fakeStats(), fakeLedger(new Error("boom")));

    const response = await app.inject({ method: "GET", url: DATA_SUMMARY_PATH });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: { code: "SUMMARY_FAILED", message: "boom" },
    } satisfies ErrorEnvelope);
  });
});
