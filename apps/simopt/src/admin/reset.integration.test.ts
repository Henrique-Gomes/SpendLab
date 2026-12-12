/**
 * Drain and reset against real stores and the real ledger service (task 4.6).
 *
 * The suite drives the whole two-service flow:
 *
 * 1. the **real ledger service** is spawned (`apps/ledger`, `tsx src/server.ts`)
 *    against a disposable `db-ledger` and `db-queue`, exactly as an operator runs
 *    it;
 * 2. the **real simopt service** is built in process against disposable
 *    `db-control`/ClickHouse/`db-queue` with `LEDGER_URL` pointing at the spawned
 *    ledger. Its ingestion loop is never started: the drain and the reset are the
 *    only things that consume, which is what makes the counts exact;
 * 3. `POST /admin/drain` processes the seeded 30,010-event backlog;
 * 4. `POST /api/data/reset` (the product path) pauses, purges, truncates,
 *    restores the seeded baseline policy, resets the ledger, and drains the
 *    republished stream;
 * 5. the same reset runs again through `POST /admin/reset` (idempotence), a
 *    ledger that refuses the reset produces a 500 (the failure contract), and a
 *    re-run recovers (the documented recovery path).
 *
 * The cases assert the *stores*, not just the responses: `policy_feature_rows`
 * rows and the derived fingerprint in ClickHouse, the surviving baseline in
 * `db-control`, and the seeded ledger counts in `db-ledger`. The cases run in
 * order and share the sandbox they build, so each one starts from what the
 * previous one left.
 *
 * Runs only when all four disposable URLs are configured, and truncates them:
 *
 *   LEDGER_TEST_DATABASE_URL=postgresql://...     # disposable db-ledger, migrated
 *   CONTROL_TEST_DATABASE_URL=postgresql://...    # disposable db-control, migrated
 *   QUEUE_TEST_DATABASE_URL=postgresql://...      # disposable db-queue, empty
 *   CLICKHOUSE_TEST_URL=http://127.0.0.1:8123     # disposable CH database
 *   CLICKHOUSE_TEST_DATABASE=spendlab_test        # (the helper refuses `spendlab`)
 *
 *   LEDGER_DATABASE_URL=$LEDGER_TEST_DATABASE_URL npm run db:migrate:ledger
 *   CONTROL_DATABASE_URL=$CONTROL_TEST_DATABASE_URL npm run db:migrate:control
 *   LEDGER_TEST_DATABASE_URL=postgresql://... \
 *     CONTROL_TEST_DATABASE_URL=postgresql://... \
 *     QUEUE_TEST_DATABASE_URL=postgresql://... \
 *     CLICKHOUSE_TEST_URL=http://127.0.0.1:8123 \
 *     CLICKHOUSE_TEST_DATABASE=spendlab_test \
 *     npx vitest run apps/simopt/src/admin/reset.integration.test.ts
 *
 * It takes roughly ten minutes: one drain and five resets, each of them a 30k
 * seed plus a 30k drain (~120 s per case with the ledger running beside vitest).
 * Never point it at the sandbox databases. The ledger client needs `apps/ledger/generated/prisma`, which
 * `npm test`'s `pretest` hook generates.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { FEATURE_VERSION, REFERENCE_FINGERPRINT } from "@spendlab/domain/features";
import { PgBoss } from "pg-boss";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DrainSummary } from "./drain.js";
import type { ResetSummary } from "./reset.js";
import type { SimoptConfig } from "../config.js";
import type { ErrorEnvelope } from "../http/errors.js";
import { TRANSACTION_CREATED_QUEUE } from "../ingest/event.js";
import { buildService, type SimoptService } from "../server.js";
import { datasetMetadataFrom, readDatasetAggregate, readIngestWatermark } from "../analytics/dataset.js";
import {
  openTestClickHouse,
  testClickHouseSettings,
  testClickHouseUrl,
  truncateAnalytics,
  type TestClickHouse,
} from "../clickhouse/test-support.js";

const LEDGER_DATABASE_URL = process.env.LEDGER_TEST_DATABASE_URL?.trim();
const CONTROL_DATABASE_URL = process.env.CONTROL_TEST_DATABASE_URL?.trim();
const QUEUE_DATABASE_URL = process.env.QUEUE_TEST_DATABASE_URL?.trim();

const missingStores =
  LEDGER_DATABASE_URL === undefined ||
  LEDGER_DATABASE_URL.length === 0 ||
  CONTROL_DATABASE_URL === undefined ||
  CONTROL_DATABASE_URL.length === 0 ||
  QUEUE_DATABASE_URL === undefined ||
  QUEUE_DATABASE_URL.length === 0 ||
  testClickHouseUrl() === undefined;

const describeWithStores = missingStores ? describe.skip : describe;

/** The documented seeded count: the drain's acceptance target. */
const SEEDED_TRANSACTIONS = 30_010;

/** Ledger boot plus schema checks. */
const LEDGER_START_TIMEOUT_MS = 60_000;

/** Setup only truncates and boots processes, but the ledger may need a moment. */
const SETUP_TIMEOUT_MS = 120_000;

/** A 30k drain is ~80 s in 16 micro-batches of 2,000. */
const DRAIN_TIMEOUT_MS = 300_000;

/** A full reset is the seed plus the drain: ~95 s measured. */
const RESET_TIMEOUT_MS = 300_000;

/** One stored `TransactionCreated` v1 envelope for the stale-event case. */
function staleEvent(transactionId: string): Record<string, unknown> {
  return {
    eventType: "TransactionCreated",
    schemaVersion: 1,
    eventId: `event-${transactionId}`,
    publishedAt: "2025-12-01T00:00:00.000Z",
    transaction: {
      id: transactionId,
      occurredAt: "2025-12-01T00:00:00.000Z",
      amountCents: 1_500,
      currency: "USD",
      description: "Stale event published before the reset",
      isStory: false,
      employee: {
        id: "emp_stale",
        name: "Stale Person",
        departmentId: "dep_stale",
        departmentName: "Stale",
        seniority: "IC",
        country: "US",
      },
      merchant: {
        id: "mer_stale",
        name: "Stale Merchant",
        category: "software",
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

/** A free loopback port, so the spawned ledger never collides with a dev server. */
async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** A ledger peer that is healthy but refuses the reset: the 500 contract. */
interface RefusingLedger {
  url: string;
  close(): Promise<void>;
}

async function startRefusingLedger(): Promise<RefusingLedger> {
  const server: Server = createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/health") {
      response.writeHead(200);
      response.end(
        JSON.stringify({
          ok: true,
          service: "ledger",
          version: "0.1.0",
          database: "up",
          queue: "up",
          stores: [],
          dataset: {
            transactions: SEEDED_TRANSACTIONS,
            employees: 107,
            merchants: 207,
            departments: 8,
            totalAmountCents: 464_058_200,
            seed: 1337,
            featureVersion: FEATURE_VERSION,
            fingerprint: REFERENCE_FINGERPRINT,
            rowCount: SEEDED_TRANSACTIONS,
            seededAt: "2026-01-02T03:04:05.000Z",
            lastTransactionAt: "2025-11-30T23:56:00.000Z",
          },
        }),
      );
      return;
    }
    if (request.url === "/admin/reset") {
      response.writeHead(500);
      response.end(
        JSON.stringify({
          ok: false,
          error: "the ledger still held 3 transaction(s) after the truncate",
        }),
      );
      return;
    }
    response.writeHead(404);
    response.end(JSON.stringify({ error: { code: "NOT_FOUND", message: "route not found" } }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describeWithStores("drain and reset (Postgres ledger + control + queue, ClickHouse analytics)", () => {
  const ledgerStoreUrl = LEDGER_DATABASE_URL as string;
  const controlUrl = CONTROL_DATABASE_URL as string;
  const queueUrl = QUEUE_DATABASE_URL as string;
  const clickhouseSettings = testClickHouseSettings();

  let ledger: Pool;
  let control: Pool;
  let ch: TestClickHouse;
  let queue: Pool;
  /** Producer side: inserts jobs exactly the way the ledger publisher does. */
  let producer: PgBoss;
  /** The spawned ledger service. */
  let ledgerProcess: ChildProcess;
  /** Everything the ledger process wrote to stderr, for failure diagnostics. */
  let ledgerStderr: string[];
  let ledgerUrl: string;
  let service: SimoptService;
  /** Extra services built per case (a refusing ledger); closed with the suite. */
  const ephemeral: SimoptService[] = [];

  function config(overrides: Partial<SimoptConfig> = {}): SimoptConfig {
    return {
      host: "127.0.0.1",
      port: 0,
      controlDatabaseUrl: controlUrl,
      queueDatabaseUrl: queueUrl,
      ledgerUrl,
      clickhouse: clickhouseSettings,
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

  /** Wait for the spawned ledger to answer `/health`. */
  async function waitForLedger(url: string): Promise<void> {
    const deadline = Date.now() + LEDGER_START_TIMEOUT_MS;
    let lastError = "no attempt";
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(2_000) });
        if (response.ok) {
          return;
        }
        lastError = `health answered ${response.status}`;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(
      `the ledger service did not answer /health within ${LEDGER_START_TIMEOUT_MS} ms: ` +
        `${lastError}; stderr: ${ledgerStderr.join("")}`,
    );
  }

  /** Put a baseline policy and two drafts in the control store, like a seed + edits. */
  async function seedControl(): Promise<void> {
    await control.query('TRUNCATE TABLE "Policy", "PolicyVersion"');
    await control.query(
      `INSERT INTO "Policy" ("id", "name")
       VALUES ('pol_corp_spend', 'Corporate spend policy')`,
    );
    await control.query(
      `INSERT INTO "PolicyVersion" ("id", "policyId", "version", "name", "description", "config", "configHash", "status")
       VALUES ('pv_prev_archived', 'pol_corp_spend', 1, 'Previous baseline', 'An older baseline.', '{"limits":{}}', 'hash-v1', 'archived'),
              ('pv_baseline', 'pol_corp_spend', 2, 'Baseline', 'Baseline policy for corporate spend.', '{"limits":{}}', 'hash-v2', 'active'),
              ('pv_draft_opt', 'pol_corp_spend', 3, 'Optimizer candidate', 'Accepted optimizer candidate.', '{"limits":{}}', 'hash-v3', 'draft'),
              ('pv_draft_manual', 'pol_corp_spend', 4, 'Manual draft', NULL, '{"limits":{}}', 'hash-v4', 'draft')`,
    );
    await control.query(
      `UPDATE "Policy" SET "activeVersionId" = 'pv_baseline' WHERE "id" = 'pol_corp_spend'`,
    );
  }

  /**
   * The state a golden path leaves behind: the baseline was active, an accepted
   * draft was activated (archiving the baseline), and another draft is pending.
   * A draft-only purge would leave `pv_draft_opt` active; the reset must return
   * `pv_baseline` instead.
   */
  async function seedActivatedControl(): Promise<void> {
    await control.query('TRUNCATE TABLE "Policy", "PolicyVersion"');
    await control.query(
      `INSERT INTO "Policy" ("id", "name")
       VALUES ('pol_corp_spend', 'Corporate spend policy')`,
    );
    await control.query(
      `INSERT INTO "PolicyVersion" ("id", "policyId", "version", "name", "description", "config", "configHash", "status")
       VALUES ('pv_prev_archived', 'pol_corp_spend', 1, 'Previous baseline', 'An older baseline.', '{"limits":{}}', 'hash-v1', 'archived'),
              ('pv_baseline', 'pol_corp_spend', 2, 'Baseline', 'Baseline policy for corporate spend.', '{"limits":{}}', 'hash-v2', 'archived'),
              ('pv_draft_opt', 'pol_corp_spend', 3, 'Optimizer candidate', 'Accepted optimizer candidate.', '{"limits":{}}', 'hash-v3', 'active'),
              ('pv_draft_manual', 'pol_corp_spend', 4, 'Manual draft', NULL, '{"limits":{}}', 'hash-v4', 'draft')`,
    );
    await control.query(
      `UPDATE "Policy" SET "activeVersionId" = 'pv_draft_opt' WHERE "id" = 'pol_corp_spend'`,
    );
  }

  /** Control-store state after a reset: the seeded baseline and nothing else. */
  async function controlState(): Promise<{
    versions: { id: string; status: string }[];
    activeVersionId: string | null;
  }> {
    const versions = await control.query<{ id: string; status: string }>(
      'SELECT "id", "status" FROM "PolicyVersion" ORDER BY "version"',
    );
    const policy = await control.query<{ activeVersionId: string | null }>(
      'SELECT "activeVersionId" FROM "Policy" WHERE "id" = \'pol_corp_spend\'',
    );
    return {
      versions: versions.rows,
      activeVersionId: policy.rows[0]?.activeVersionId ?? null,
    };
  }

  async function analyticsState(): Promise<{
    rows: number;
    fingerprint: string | null;
    processedEvents: number | null;
    staleRows: number;
  }> {
    const table = `${ch.settings.database}.policy_feature_rows`;
    const [rows] = await ch.executor.query<{ count: number | string }>(
      `SELECT count() AS count FROM ${table} FINAL`,
    );
    const [stale] = await ch.executor.query<{ count: number | string }>(
      `SELECT count() AS count FROM ${table} FINAL WHERE transaction_id LIKE 'txn_stale%'`,
    );
    const metadata = datasetMetadataFrom(
      await readDatasetAggregate({ executor: ch.executor, database: ch.settings.database }),
    );
    const ingest = await readIngestWatermark({
      executor: ch.executor,
      database: ch.settings.database,
    });
    return {
      rows: Number(rows?.count ?? 0),
      fingerprint: metadata?.fingerprint ?? null,
      processedEvents: ingest.updatedAt === null ? null : ingest.processedEventCount,
      staleRows: Number(stale?.count ?? 0),
    };
  }

  async function ledgerTransactions(): Promise<number> {
    const { rows } = await ledger.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM "Transaction"',
    );
    return rows[0]?.count ?? 0;
  }

  /** Publish stale events that a reset must discard instead of ingesting. */
  async function publishStale(count: number): Promise<void> {
    const ids = await producer.insert(
      TRANSACTION_CREATED_QUEUE,
      Array.from({ length: count }, (_, index) => ({
        retryLimit: 0,
        data: staleEvent(`txn_stale_${index}`),
      })),
      { returnId: true },
    );
    if (ids === null || ids.length !== count) {
      throw new Error("the queue did not accept the stale test jobs");
    }
  }

  async function drain(): Promise<DrainSummary> {
    const response = await service.app.inject({ method: "POST", url: "/admin/drain" });
    expect(response.statusCode).toBe(200);
    return response.json() as DrainSummary;
  }

  async function reset(path = "/api/data/reset"): Promise<ResetSummary> {
    const response = await service.app.inject({ method: "POST", url: path });
    expect(response.statusCode).toBe(200);
    return response.json() as ResetSummary;
  }

  beforeAll(async () => {
    ch = await openTestClickHouse();
    ledger = new Pool({ connectionString: ledgerStoreUrl, max: 2 });
    control = new Pool({ connectionString: controlUrl, max: 2 });
    queue = new Pool({ connectionString: queueUrl, max: 2 });
    await Promise.all([
      ledger.query("SELECT 1"),
      control.query("SELECT 1"),
      queue.query("SELECT 1"),
    ]);

    for (const [pool, table, envVar] of [
      [ledger, 'public."Transaction"', "LEDGER_TEST_DATABASE_URL"],
      [control, 'public."Policy"', "CONTROL_TEST_DATABASE_URL"],
    ] as const) {
      if (!(await tableExists(pool, table))) {
        throw new Error(`${envVar} does not have its schema; run the matching npm run db:migrate:* first`);
      }
    }

    // Empty stores: the suite builds its own state case by case.
    await ledger.query(
      'TRUNCATE TABLE "Transaction", "Employee", "Merchant", "Department", "LedgerMeta"',
    );
    await truncateAnalytics(ch);
    await seedControl();

    producer = new PgBoss({ connectionString: queueUrl, schema: "pgboss" });
    await producer.start();
    await producer.createQueue(TRANSACTION_CREATED_QUEUE, {
      retryLimit: 0,
      retryDelay: 0,
      retryBackoff: false,
    });
    for (const table of ["pgboss.job", "pgboss.archive"]) {
      if (await tableExists(queue, table)) {
        await queue.query(`TRUNCATE TABLE ${table}`);
      }
    }

    // The real ledger service, on its own stores and queue.
    const port = await freePort();
    ledgerUrl = `http://127.0.0.1:${port}`;
    const ledgerDirectory = fileURLToPath(new URL("../../../ledger", import.meta.url));
    ledgerStderr = [];
    ledgerProcess = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
      cwd: ledgerDirectory,
      env: {
        ...process.env,
        LEDGER_DATABASE_URL: ledgerStoreUrl,
        QUEUE_DATABASE_URL: queueUrl,
        PORT: String(port),
        HOST: "127.0.0.1",
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    ledgerProcess.stderr?.on("data", (chunk: Buffer) => ledgerStderr.push(chunk.toString()));
    await waitForLedger(ledgerUrl);

    // The ingestion loop is never started: the drain and the reset do the work,
    // so the processed counts are exact.
    service = buildService(config(), { logger: false });
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await Promise.all(ephemeral.splice(0).map((extra) => extra.app.close()));
    await service?.app.close();
    ledgerProcess?.kill("SIGTERM");
    await producer?.stop({ graceful: false, timeout: 2_000 });
    await ch?.close();
    await Promise.all([ledger?.end(), control?.end(), queue?.end()]);
  });

  it(
    "drains the seeded 30,010-event backlog and returns lag 0",
    async () => {
      // Seed the ledger the way an operator does: its own reset truncates and
      // reseeds through the ingest path, and publishes one event per row.
      const seeded = await fetch(`${ledgerUrl}/admin/reset`, { method: "POST" });
      expect(seeded.status).toBe(200);
      const seededBody = (await seeded.json()) as {
        dataset: { transactions: number; fingerprint: string };
        events: { published: number };
      };
      expect(seededBody.dataset.transactions).toBe(SEEDED_TRANSACTIONS);
      expect(seededBody.dataset.fingerprint).toBe(REFERENCE_FINGERPRINT);
      expect(seededBody.events.published).toBe(SEEDED_TRANSACTIONS);

      // Nothing has consumed: the summary reports the whole backlog as lag.
      const before = await service.app.inject({ method: "GET", url: "/api/data/summary" });
      expect(before.json()).toMatchObject({ featureRows: 0, lag: SEEDED_TRANSACTIONS });

      const summary = await drain();

      expect(summary).toMatchObject({
        ok: true,
        processed: SEEDED_TRANSACTIONS,
        received: SEEDED_TRANSACTIONS,
        dropped: 0,
        batches: 16,
        featureRows: SEEDED_TRANSACTIONS,
        fingerprint: REFERENCE_FINGERPRINT,
        lag: 0,
      });
      // The aggregate that proves a complete drain: rows match the seed and the
      // dataset identity is the reference fingerprint.
      expect(await analyticsState()).toMatchObject({
        rows: SEEDED_TRANSACTIONS,
        fingerprint: REFERENCE_FINGERPRINT,
        processedEvents: SEEDED_TRANSACTIONS,
      });

      // A second drain finds nothing to do and still reports zero lag.
      expect(await drain()).toMatchObject({ processed: 0, batches: 0, lag: 0 });
    },
    DRAIN_TIMEOUT_MS,
  );

  it(
    "clears the queue and analytics and restores the seeded baseline through POST /api/data/reset",
    async () => {
      // The previous case left a caught-up sandbox. Simulate what the golden path
      // leaves behind — an activated candidate plus a pending draft — and add
      // events that a reset must discard rather than ingest.
      await seedActivatedControl();
      await publishStale(3);

      const summary = await reset("/api/data/reset");

      expect(summary.ok).toBe(true);
      expect(summary.cleared).toMatchObject({
        featureRows: SEEDED_TRANSACTIONS,
        processedEvents: SEEDED_TRANSACTIONS,
        drafts: 1,
        versions: 3,
        baselineRestored: true,
      });
      expect(summary.ledger.dataset).toMatchObject({
        seed: 1337,
        featureVersion: FEATURE_VERSION,
        fingerprint: REFERENCE_FINGERPRINT,
        transactions: SEEDED_TRANSACTIONS,
      });
      expect(summary.ledger.events).toMatchObject({
        published: SEEDED_TRANSACTIONS,
        failed: 0,
      });
      expect(summary.drain).toMatchObject({
        processed: SEEDED_TRANSACTIONS,
        dropped: 0,
        batches: 16,
        featureRows: SEEDED_TRANSACTIONS,
        fingerprint: REFERENCE_FINGERPRINT,
        lag: 0,
      });
      expect(summary.lag).toBe(0);

      // The stores, not just the response.
      expect(await ledgerTransactions()).toBe(SEEDED_TRANSACTIONS);
      expect(await analyticsState()).toMatchObject({
        rows: SEEDED_TRANSACTIONS,
        fingerprint: REFERENCE_FINGERPRINT,
        processedEvents: SEEDED_TRANSACTIONS,
        staleRows: 0,
      });
      // Every sandbox version is gone: the control store is exactly the seed's
      // one policy with `pv_baseline` active, not the activated candidate.
      expect(await controlState()).toEqual({
        versions: [{ id: "pv_baseline", status: "active" }],
        activeVersionId: "pv_baseline",
      });
    },
    RESET_TIMEOUT_MS,
  );

  it(
    "is idempotent: further resets through the internal path reproduce the baseline",
    async () => {
      await seedControl();
      await publishStale(3);

      const summary = await reset("/admin/reset");

      expect(summary).toMatchObject({
        ok: true,
        cleared: { featureRows: SEEDED_TRANSACTIONS, drafts: 2, versions: 3, baselineRestored: true },
        lag: 0,
      });
      expect(summary.ledger.dataset.fingerprint).toBe(REFERENCE_FINGERPRINT);
      expect(await analyticsState()).toMatchObject({
        rows: SEEDED_TRANSACTIONS,
        fingerprint: REFERENCE_FINGERPRINT,
        staleRows: 0,
      });
      expect(await controlState()).toEqual({
        versions: [{ id: "pv_baseline", status: "active" }],
        activeVersionId: "pv_baseline",
      });

      // ... and a run with nothing left to clear still restores the same state.
      const third = await reset("/admin/reset");
      expect(third.cleared.drafts).toBe(0);
      expect(third.cleared.versions).toBe(0);
      expect(third.cleared.baselineRestored).toBe(true);
      expect(third.lag).toBe(0);
      expect(await analyticsState()).toMatchObject({
        rows: SEEDED_TRANSACTIONS,
        fingerprint: REFERENCE_FINGERPRINT,
      });
    },
    RESET_TIMEOUT_MS * 2,
  );

  it(
    "returns 500 with the stable envelope when the ledger refuses the reset",
    async () => {
      const refusing = await startRefusingLedger();
      try {
        const broken = buildService(config({ ledgerUrl: refusing.url }), { logger: false });
        ephemeral.push(broken);

        const response = await broken.app.inject({ method: "POST", url: "/admin/reset" });

        expect(response.statusCode).toBe(500);
        expect(response.json()).toEqual({
          error: {
            code: "RESET_FAILED",
            message:
              "ledger reset failed: ledger reset answered 500 Internal Server Error: " +
              "the ledger still held 3 transaction(s) after the truncate",
          },
        } satisfies ErrorEnvelope);
        // The earlier steps did run: analytics is empty and the queue is purged.
        expect(await analyticsState()).toMatchObject({ rows: 0, fingerprint: null });
      } finally {
        await refusing.close();
      }
    },
    DRAIN_TIMEOUT_MS,
  );

  it(
    "returns 500 with the stable envelope when the ClickHouse store is unreachable",
    async () => {
      // A dead analytics store fails the truncate step; the reset reports the
      // step and a 500 instead of claiming a clean sandbox.
      const broken = buildService(
        config({ clickhouse: { ...clickhouseSettings, url: "http://127.0.0.1:1" } }),
        { logger: false },
      );
      ephemeral.push(broken);

      const response = await broken.app.inject({ method: "POST", url: "/admin/reset" });

      expect(response.statusCode).toBe(500);
      const body = response.json() as ErrorEnvelope;
      expect(body.error.code).toBe("RESET_FAILED");
      expect(body.error.message).toContain("analytics truncate failed");
      // The failure is at the truncate: the queue was purged and analytics was
      // not touched, so the store still reports what the previous case left.
      expect((await analyticsState()).rows).toBe(0);
    },
    DRAIN_TIMEOUT_MS,
  );

  it(
    "recovers from a failed reset: re-running restores the baseline",
    async () => {
      // The refusing reset purged the queue and truncated analytics, so the
      // sandbox is mid-reset. Re-running is the documented recovery path.
      expect(await analyticsState()).toMatchObject({ rows: 0 });

      const summary = await reset("/admin/reset");

      expect(summary.lag).toBe(0);
      expect(await analyticsState()).toMatchObject({
        rows: SEEDED_TRANSACTIONS,
        fingerprint: REFERENCE_FINGERPRINT,
      });
    },
    RESET_TIMEOUT_MS,
  );
});
