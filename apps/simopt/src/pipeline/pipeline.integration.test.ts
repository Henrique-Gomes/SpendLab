/**
 * Pipeline state against real stores (task 4.5 acceptance).
 *
 * The suite drives the real service — real pg-boss producer, real consumer, real
 * `db-control`/`db-analytics`/`db-queue` — and a **mock ledger** that serves the
 * ledger's `GET /health` body with the transaction totals the case needs. That is
 * the split's seam: simopt measures lag over HTTP, never by reading `db-ledger`.
 *
 * Cases:
 *
 * 1. health 200 with all three stores, an empty analytics store, and zero lag;
 * 2. summary/health report positive lag after events are published but before
 *    they are drained;
 * 3. summary/health report zero lag after the drain, with the dataset metadata,
 *    the watermark, and the processed count caught up;
 * 4. an unreachable ledger is reported as unknown with `lag: null` while the
 *    endpoint stays 200 and simopt's own stores stay up;
 * 5. health returns 503 when control, analytics, or the queue is unreachable.
 *
 * Runs only when the three disposable stores are configured, and truncates them:
 *
 *   CONTROL_TEST_DATABASE_URL=postgresql://...    # disposable db-control, migrated
 *   ANALYTICS_TEST_DATABASE_URL=postgresql://...  # disposable db-analytics, migrated
 *   QUEUE_TEST_DATABASE_URL=postgresql://...      # disposable db-queue, empty
 *
 *   CONTROL_DATABASE_URL=$CONTROL_TEST_DATABASE_URL npm run db:migrate:control
 *   ANALYTICS_DATABASE_URL=$ANALYTICS_TEST_DATABASE_URL npm run db:migrate:analytics
 *   npx vitest run apps/simopt/src/pipeline
 *
 * Never point these at the sandbox databases: the suite truncates all three.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PgBoss } from "pg-boss";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { HealthBody } from "../health/routes.js";
import type { DataSummaryBody } from "../data/routes.js";
import { TRANSACTION_CREATED_QUEUE } from "../ingest/event.js";
import type { IngestionConsumer } from "../ingest/consumer.js";
import { buildService, type SimoptService } from "../server.js";
import type { SimoptConfig } from "../config.js";

const CONTROL_DATABASE_URL = process.env.CONTROL_TEST_DATABASE_URL?.trim();
const ANALYTICS_DATABASE_URL = process.env.ANALYTICS_TEST_DATABASE_URL?.trim();
const QUEUE_DATABASE_URL = process.env.QUEUE_TEST_DATABASE_URL?.trim();

const missingStores =
  CONTROL_DATABASE_URL === undefined ||
  CONTROL_DATABASE_URL.length === 0 ||
  ANALYTICS_DATABASE_URL === undefined ||
  ANALYTICS_DATABASE_URL.length === 0 ||
  QUEUE_DATABASE_URL === undefined ||
  QUEUE_DATABASE_URL.length === 0;

const describeWithStores = missingStores ? describe.skip : describe;

/** A URL nothing listens on: probing or querying it fails fast. */
const DEAD_DATABASE_URL = "postgresql://127.0.0.1:1/spendlab_missing";

/** A ledger URL nothing listens on, for the "ledger unknown" cases. */
const DEAD_LEDGER_URL = "http://127.0.0.1:1";

/** One stored `TransactionCreated` v1 envelope, complete enough to be applied. */
function transactionCreated(transactionId: string, occurredAt: string, amountCents = 4_200): Record<string, unknown> {
  return {
    eventType: "TransactionCreated",
    schemaVersion: 1,
    eventId: `event-${transactionId}`,
    publishedAt: "2025-01-15T12:00:00.000Z",
    transaction: {
      id: transactionId,
      occurredAt,
      amountCents,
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
  };
}

/** The totals the mock ledger reports; the cases set them per scenario. */
interface LedgerState {
  transactions: number;
  totalAmountCents: number;
}

interface LedgerMock {
  url: string;
  state: LedgerState;
  close(): Promise<void>;
}

/**
 * Start a fake ledger service.
 *
 * It answers `GET /health` with the body the real ledger builds, so the client
 * under test parses a realistic payload. The transaction totals — the only thing
 * lag needs — are writable between assertions.
 */
async function startLedgerMock(): Promise<LedgerMock> {
  const state: LedgerState = { transactions: 0, totalAmountCents: 0 };
  const server: Server = createServer((request, response) => {
    if (request.url !== "/health") {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: "NOT_FOUND", message: "route not found" } }));
      return;
    }
    const seeded = state.transactions > 0;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        ok: true,
        service: "ledger",
        version: "0.1.0",
        database: "up",
        queue: "up",
        dataset: {
          transactions: state.transactions,
          employees: seeded ? 1 : 0,
          merchants: seeded ? 1 : 0,
          departments: seeded ? 1 : 0,
          totalAmountCents: state.totalAmountCents,
          seed: seeded ? 1337 : null,
          featureVersion: seeded ? "features-v1" : null,
          fingerprint: seeded ? "mock-ledger-fingerprint" : null,
          rowCount: seeded ? state.transactions : null,
          seededAt: seeded ? "2026-01-02T03:04:05.000Z" : null,
          lastTransactionAt: seeded ? "2025-01-15T10:32:00.000Z" : null,
        },
        stores: [],
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    state,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describeWithStores("pipeline state (Postgres control + analytics + queue)", () => {
  const controlUrl = CONTROL_DATABASE_URL as string;
  const analyticsUrl = ANALYTICS_DATABASE_URL as string;
  const queueUrl = QUEUE_DATABASE_URL as string;

  let analytics: Pool;
  let queue: Pool;
  let control: Pool;
  /** Producer side: inserts jobs exactly the way the ledger publisher does. */
  let producer: PgBoss;
  let ledger: LedgerMock;
  let service: SimoptService;
  /** Extra services built per case (dead stores); closed after each test. */
  let ephemeral: SimoptService[];

  function config(overrides: Partial<SimoptConfig> = {}): SimoptConfig {
    return {
      host: "127.0.0.1",
      port: 0,
      controlDatabaseUrl: controlUrl,
      analyticsDatabaseUrl: analyticsUrl,
      queueDatabaseUrl: queueUrl,
      ledgerUrl: ledger.url,
      ...overrides,
    };
  }

  async function tableExists(pool: Pool, qualifiedName: string): Promise<boolean> {
    const { rows } = await pool.query<{ exists: boolean }>(
      "SELECT to_regclass($1) IS NOT NULL AS exists",
      [qualifiedName],
    );
    return rows[0]?.exists === true;
  }

  async function publish(events: Record<string, unknown>[]): Promise<void> {
    const ids = await producer.insert(
      TRANSACTION_CREATED_QUEUE,
      events.map((envelope) => ({ retryLimit: 0, data: envelope })),
      { returnId: true },
    );
    if (ids === null || ids.length !== events.length) {
      throw new Error("the queue did not accept every test job");
    }
  }

  /** Drain the queue the way the golden path does: poll until it is empty. */
  async function drain(ingestion: IngestionConsumer): Promise<{ processed: number; polls: number }> {
    let processed = 0;
    for (let poll = 0; poll < 20; poll++) {
      const outcome = await ingestion.pollOnce();
      processed += outcome.processed;
      if (outcome.received === 0) {
        return { processed, polls: poll };
      }
    }
    throw new Error("the queue did not drain");
  }

  async function health(app: SimoptService["app"]): Promise<HealthBody> {
    const response = await app.inject({ method: "GET", url: "/health" });
    return response.json() as HealthBody;
  }

  async function summary(app: SimoptService["app"]): Promise<DataSummaryBody> {
    const response = await app.inject({ method: "GET", url: "/api/data/summary" });
    return response.json() as DataSummaryBody;
  }

  beforeAll(async () => {
    analytics = new Pool({ connectionString: analyticsUrl, max: 2 });
    queue = new Pool({ connectionString: queueUrl, max: 2 });
    control = new Pool({ connectionString: controlUrl, max: 2 });
    await Promise.all([
      analytics.query("SELECT 1"),
      queue.query("SELECT 1"),
      control.query("SELECT 1"),
    ]);

    if (!(await tableExists(analytics, 'public."PolicyFeatureRow"'))) {
      throw new Error(
        "ANALYTICS_TEST_DATABASE_URL does not have the analytics schema; run `ANALYTICS_DATABASE_URL=<url> npm run db:migrate:analytics` first",
      );
    }
    if (!(await tableExists(control, 'public."Policy"'))) {
      throw new Error(
        "CONTROL_TEST_DATABASE_URL does not have the control schema; run `CONTROL_DATABASE_URL=<url> npm run db:migrate:control` first",
      );
    }

    producer = new PgBoss({ connectionString: queueUrl, schema: "pgboss" });
    await producer.start();
    await producer.createQueue(TRANSACTION_CREATED_QUEUE, {
      retryLimit: 0,
      retryDelay: 0,
      retryBackoff: false,
    });

    ledger = await startLedgerMock();
    ephemeral = [];
    service = buildService(config(), { logger: false });
  });

  beforeEach(async () => {
    await analytics.query('TRUNCATE TABLE "PolicyFeatureRow", "IngestState", "FeatureMeta"');
    if (await tableExists(queue, "pgboss.job")) {
      await queue.query("TRUNCATE TABLE pgboss.job");
    }
    if (await tableExists(queue, "pgboss.archive")) {
      await queue.query("TRUNCATE TABLE pgboss.archive");
    }
    ledger.state.transactions = 0;
    ledger.state.totalAmountCents = 0;
    await Promise.all(ephemeral.splice(0).map((extra) => extra.app.close()));
  });

  afterAll(async () => {
    await Promise.all(ephemeral.splice(0).map((extra) => extra.app.close()));
    await service?.app.close();
    await producer?.stop({ graceful: false, timeout: 2_000 });
    await ledger?.close();
    await analytics?.end();
    await queue?.end();
    await control?.end();
  });

  it("reports 200 with every store, no dataset, and zero lag on an empty caught-up sandbox", async () => {
    const response = await service.app.inject({ method: "GET", url: "/health" });

    expect(response.statusCode).toBe(200);
    const body = response.json() as HealthBody;
    expect(body).toMatchObject({
      ok: true,
      service: "simopt",
      control: "up",
      analytics: "up",
      queue: "up",
      lag: 0,
      featureRows: 0,
      dataset: null,
    });
    expect(body.stores.map((store) => [store.name, store.ok])).toEqual([
      ["control", true],
      ["analytics", true],
      ["queue", true],
    ]);
    expect(body.ingest).toEqual({
      lastProcessedEventAt: null,
      processedEventCount: 0,
      lastEventId: null,
      updatedAt: null,
    });
    expect(body.ledger).toMatchObject({ status: "up", transactions: 0 });
  });

  it("reports positive lag after publishing but before draining", async () => {
    await publish([
      transactionCreated("txn_lag_a", "2025-01-02T08:00:00.000Z"),
      transactionCreated("txn_lag_b", "2025-01-03T09:30:00.000Z"),
      transactionCreated("txn_lag_c", "2025-01-04T18:45:00.000Z"),
    ]);
    // The ledger committed all three; the consumer has not polled yet.
    ledger.state.transactions = 3;
    ledger.state.totalAmountCents = 12_600;

    const summaryBody = await summary(service.app);
    expect(summaryBody.transactions.count).toBe(0);
    expect(summaryBody.featureRows).toBe(0);
    expect(summaryBody.dataset).toBeNull();
    expect(summaryBody.ingest.processedEventCount).toBe(0);
    expect(summaryBody.ledger).toMatchObject({ status: "up", transactions: 3 });
    expect(summaryBody.lag).toBe(3);

    // Health answers the same lag, so a container healthcheck sees the backlog.
    const healthBody = await health(service.app);
    expect(healthBody.ok).toBe(true);
    expect(healthBody.featureRows).toBe(0);
    expect(healthBody.ledger).toMatchObject({ status: "up", transactions: 3 });
    expect(healthBody.lag).toBe(3);
  });

  it("reports zero lag, a caught-up watermark, and dataset metadata after the drain", async () => {
    const ids = Array.from({ length: 12 }, (_, index) => `txn_drain_${String(index).padStart(2, "0")}`);
    await publish(ids.map((id, index) => transactionCreated(id, `2025-02-${String(index + 1).padStart(2, "0")}T10:00:00.000Z`)));
    ledger.state.transactions = ids.length;
    ledger.state.totalAmountCents = ids.length * 4_200;

    // Before the drain the summary is behind by every published event.
    expect((await summary(service.app)).lag).toBe(ids.length);

    const { processed } = await drain(service.ingestion);
    expect(processed).toBe(ids.length);

    const body = await summary(service.app);
    expect(body.transactions.count).toBe(ids.length);
    expect(body.featureRows).toBe(ids.length);
    expect(body.transactions.amountCents).toBe(ids.length * 4_200);
    expect(body.transactions.firstAt).toBe("2025-02-01T10:00:00.000Z");
    expect(body.transactions.lastAt).toBe("2025-02-12T10:00:00.000Z");
    expect(body.transactions.stories).toBe(0);
    expect(body.dataset).toMatchObject({
      featureVersion: "features-v1",
      seed: 1337,
      rowCount: ids.length,
      lastTransactionAt: "2025-02-12T10:00:00.000Z",
      // `DEFAULT_LABEL_AS_OF` from `@spendlab/domain/labels`.
      labelAsOf: "2026-02-28T23:59:59.999Z",
      riskEngineVersion: "risk-engine-sim@1",
    });
    expect(body.ingest.processedEventCount).toBe(ids.length);
    expect(body.ingest.lastProcessedEventAt).toBe("2025-01-15T12:00:00.000Z");
    expect(body.ingest.lastEventId).not.toBeNull();
    expect(body.ledger).toMatchObject({ status: "up", transactions: ids.length });
    expect(body.lag).toBe(0);

    const healthBody = await health(service.app);
    expect(healthBody.ok).toBe(true);
    expect(healthBody.featureRows).toBe(ids.length);
    expect(healthBody.dataset).toMatchObject({ rowCount: ids.length });
    expect(healthBody.lag).toBe(0);
  });

  it("reports an unknown ledger with null lag while its own stores stay healthy", async () => {
    await publish([transactionCreated("txn_peer", "2025-03-01T12:00:00.000Z")]);
    await drain(service.ingestion);

    // Same stores, a ledger nothing listens on: the peer, not the service, is down.
    const peerless = buildService(config({ ledgerUrl: DEAD_LEDGER_URL }), { logger: false });
    ephemeral.push(peerless);
    ledger.state.transactions = 0;

    const response = await peerless.app.inject({ method: "GET", url: "/health" });
    expect(response.statusCode).toBe(200);
    const healthBody = response.json() as HealthBody;
    expect(healthBody.ok).toBe(true);
    expect(healthBody.analytics).toBe("up");
    expect(healthBody.ledger).toMatchObject({ status: "unknown", transactions: null });
    expect(healthBody.ledger?.error).toEqual(expect.any(String));
    expect(healthBody.lag).toBeNull();
    expect(healthBody.featureRows).toBe(1);

    const summaryResponse = await peerless.app.inject({ method: "GET", url: "/api/data/summary" });
    expect(summaryResponse.statusCode).toBe(200);
    const summaryBody = summaryResponse.json() as DataSummaryBody;
    expect(summaryBody.ledger.status).toBe("unknown");
    expect(summaryBody.lag).toBeNull();
    expect(summaryBody.featureRows).toBe(1);
  });

  it("reports an unset ledger URL as unknown rather than zero lag", async () => {
    const peerless = buildService(config({ ledgerUrl: undefined }), { logger: false });
    ephemeral.push(peerless);

    const body = await summary(peerless.app);

    expect(body.ledger).toMatchObject({ status: "unknown", transactions: null, error: "LEDGER_URL is not set" });
    expect(body.lag).toBeNull();
  });

  it.each([
    ["control", "CONTROL_DATABASE_URL"],
    ["analytics", "ANALYTICS_DATABASE_URL"],
    ["queue", "QUEUE_DATABASE_URL"],
  ] as const)("returns 503 when the %s store is unreachable", async (name, envVar) => {
    const broken = buildService(
      config({
        controlDatabaseUrl: name === "control" ? DEAD_DATABASE_URL : controlUrl,
        analyticsDatabaseUrl: name === "analytics" ? DEAD_DATABASE_URL : analyticsUrl,
        queueDatabaseUrl: name === "queue" ? DEAD_DATABASE_URL : queueUrl,
      }),
      { logger: false },
    );
    ephemeral.push(broken);

    const response = await broken.app.inject({ method: "GET", url: "/health" });

    expect(response.statusCode).toBe(503);
    const body = response.json() as HealthBody;
    expect(body.ok).toBe(false);
    expect(body[name]).toBe("down");
    expect(body.error).toContain(`${name} store unavailable`);
    expect(body.stores.map((store) => [store.name, store.envVar, store.ok])).toContainEqual([
      name,
      envVar,
      false,
    ]);
    // The pipeline state is not reported from a half-readable service.
    expect(body.lag).toBeUndefined();
  });
});
