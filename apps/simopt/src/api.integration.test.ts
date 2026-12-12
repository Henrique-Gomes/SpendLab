/**
 * Simopt API contract against real stores (task 4.7 acceptance).
 *
 * The suite drives the real topology, end to end:
 *
 * 1. the **real ledger seed** (`apps/ledger/src/seed/main.ts`, run the way
 *    `npm run db:seed:ledger` runs it) loads the 30,010-transaction dataset into a
 *    disposable `db-ledger`, appends the 20,472 deterministic outcome
 *    observations, and publishes one `TransactionCreated` and one
 *    `OutcomeObserved` event each into a disposable `db-queue`;
 * 2. the **real simopt ingestion consumer** drains both queues into a disposable
 *    ClickHouse database, so every feature row and every replica observation is
 *    produced by the pipeline and read with `FINAL`; labels are then derived at
 *    read time by the service under test;
 * 3. the **real baseline seed command** (`npm run db:seed:simopt`, run as a
 *    subprocess) creates `pol_corp_spend` / `pv_baseline` in a disposable
 *    `db-control` with metrics computed from the drained rows;
 * 4. the **real Fastify service** answers the policy, simulation, evaluation, and
 *    optimization routes over `app.inject`, with a mock ledger peer serving the
 *    ledger totals over HTTP for lag.
 *
 * Cases assert the documented demo numbers, not just the status codes: baseline
 * metrics 57.9% review / 11.8% bad approvals / 6.1% deny / $212,072 review cost,
 * 30,010 decisions per simulation, and the default optimizer run at 7
 * evaluations, 20.4% review, 5.8% bad approvals, 6.1% deny. The policy lifecycle,
 * activation, compare, error paths, and the seed's idempotence are covered too.
 *
 * Runs only when all four disposable store URLs are configured, and truncates
 * them:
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
 *     npx vitest run apps/simopt/src/api.integration.test.ts
 *
 * Never point these at the sandbox databases: the suite truncates all four.
 * The ledger and simopt seed subprocesses need the generated Prisma clients,
 * which `npm test`'s `pretest` hook and `npm run typecheck` produce.
 */

import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_LABEL_AS_OF } from "@spendlab/domain/labels";
import { defaultPolicyConfig, type PolicyConfig } from "@spendlab/domain/policy";
import { hashConfig } from "@spendlab/domain/hash";
import { REFERENCE_FINGERPRINT, timeFeatures } from "@spendlab/domain/features";
import { STORY_ROW_LIMIT } from "./analytics/stats.js";
import {
  datasetMetadataFrom,
  readDatasetAggregate,
  readOutcomeWatermark,
} from "./analytics/dataset.js";
import {
  openTestClickHouse,
  testClickHouseSettings,
  testClickHouseUrl,
  truncateAnalytics,
  type TestClickHouse,
} from "./clickhouse/test-support.js";
import type { DataSummaryBody } from "./data/routes.js";
import type { ErrorEnvelope } from "./http/errors.js";
import type { HealthBody } from "./health/routes.js";
import type { OptimizationBody, SimulationBody } from "./sim/routes.js";
import type { SimulationResponse } from "./sim/simulate.js";
import type { SimoptConfig } from "./config.js";
import { buildService, type SimoptService } from "./server.js";
import type { PolicyRecord, PolicyVersionRecord } from "./policies/types.js";

const run = promisify(execFile);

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

/** The documented seeded dataset. */
const SEEDED_TRANSACTIONS = 30_010;
const TOTAL_AMOUNT_CENTS = 464_058_200;
const STORY_TRANSACTIONS = 10;
/** The deterministic outcome observations the ledger seed appends. */
const SEEDED_OUTCOMES = 20_472;
/** The derived label distribution at the dataset label date (90-day maturity). */
const BAD_LABELS = 5_400;
const CLEAN_LABELS = 24_610;

/** The documented demo rates (rounded to one decimal for assertions). */
const BASELINE_REVIEW_RATE = 57.9;
const BASELINE_BAD_APPROVAL_RATE = 11.8;
const BASELINE_DENY_RATE = 6.1;
const BASELINE_REVIEW_COST_CENTS = 21_207_200;
const OPTIMIZER_EVALUATIONS = 7;
const OPTIMIZER_REVIEW_RATE = 20.4;
const OPTIMIZER_BAD_APPROVAL_RATE = 5.8;
const OPTIMIZER_DENY_RATE = 6.1;

/** The seeded baseline identity. */
const POLICY_ID = "pol_corp_spend";
const BASELINE_VERSION_ID = "pv_baseline";

/** Timings: a 30k seed + 16-batch drain is ~90 s locally. */
const SETUP_TIMEOUT_MS = 900_000;
const SEED_TIMEOUT_MS = 300_000;
const SIMULATION_TIMEOUT_MS = 120_000;
const OPTIMIZATION_TIMEOUT_MS = 120_000;

const ISO_UTC = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;

function round1(value: number): number {
  return Math.round(value * 1000) / 10;
}

interface ApiResponse<T> {
  status: number;
  body: T;
}

interface LedgerDataset {
  transactions: number;
  outcomes: number;
  employees: number;
  merchants: number;
  departments: number;
  totalAmountCents: number;
  seed: number | null;
  featureVersion: string | null;
  fingerprint: string | null;
  rowCount: number | null;
  seededAt: string | null;
  lastTransactionAt: string | null;
}

interface LedgerMock {
  url: string;
  close(): Promise<void>;
}

/** The demo-safe policy config used for the stricter version in the compare case. */
const TIGHTER_CONFIG: PolicyConfig = {
  ...defaultPolicyConfig,
  limits: { ...defaultPolicyConfig.limits, perTransactionCents: 25_000 },
};

describeWithStores("simopt API against disposable stores", () => {
  const ledgerUrl = LEDGER_DATABASE_URL as string;
  const controlUrl = CONTROL_DATABASE_URL as string;
  const queueUrl = QUEUE_DATABASE_URL as string;
  const clickhouseSettings = testClickHouseSettings();

  let ledger: Pool;
  let control: Pool;
  let ch: TestClickHouse;
  let queue: Pool;
  let ledgerMock: LedgerMock;
  let service: SimoptService;

  /** One transaction id the evaluation route can address. */
  let sampleTransactionId: string;
  /** The seeded baseline version, captured before activation mutates statuses. */
  let seededBaseline: PolicyVersionRecord;

  function config(overrides: Partial<SimoptConfig> = {}): SimoptConfig {
    return {
      host: "127.0.0.1",
      port: 0,
      controlDatabaseUrl: controlUrl,
      queueDatabaseUrl: queueUrl,
      ledgerUrl: ledgerMock.url,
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

  async function api<T>(
    method: "GET" | "POST",
    url: string,
    payload?: unknown,
  ): Promise<ApiResponse<T>> {
    const response = await service.app.inject({
      method,
      url,
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
    return { status: response.statusCode, body: response.json() as T };
  }

  async function truncateAll(): Promise<void> {
    await truncateAnalytics(ch);
    await control.query('TRUNCATE TABLE "PolicyVersion", "Policy"');
    await ledger.query(
      'TRUNCATE TABLE "transaction_outcomes", "Transaction", "Employee", "Merchant", "Department", "LedgerMeta"',
    );
    await queue.query("DROP SCHEMA IF EXISTS pgboss CASCADE");
  }

  /** Seed the ledger exactly as an operator runs the ledger seed. */
  async function seedLedger(): Promise<void> {
    const cwd = fileURLToPath(new URL("../../ledger", import.meta.url));
    const { stdout } = await run(process.execPath, ["--import", "tsx", "src/seed/main.ts"], {
      cwd,
      env: {
        ...process.env,
        LEDGER_DATABASE_URL: ledgerUrl,
        QUEUE_DATABASE_URL: queueUrl,
      },
      maxBuffer: 16 * 1024 * 1024,
    });

    const start = stdout.lastIndexOf("\n{");
    if (start < 0) {
      throw new Error(`ledger seed printed no summary: ${stdout}`);
    }
    const parsed = JSON.parse(stdout.slice(start)) as {
      fingerprint?: string;
      transactions?: number;
      eventsPublished?: number;
      outcomes?: number;
      outcomeEventsPublished?: number;
    };
    if (parsed.fingerprint !== REFERENCE_FINGERPRINT) {
      throw new Error(`ledger seed fingerprint ${String(parsed.fingerprint)} is not the reference`);
    }
    if (parsed.transactions !== SEEDED_TRANSACTIONS) {
      throw new Error(`ledger seed committed ${String(parsed.transactions)} transactions`);
    }
    if (parsed.eventsPublished !== SEEDED_TRANSACTIONS) {
      throw new Error(`ledger seed published ${String(parsed.eventsPublished)} events`);
    }
    if (parsed.outcomes !== SEEDED_OUTCOMES) {
      throw new Error(`ledger seed committed ${String(parsed.outcomes)} outcome observations`);
    }
    if (parsed.outcomeEventsPublished !== SEEDED_OUTCOMES) {
      throw new Error(
        `ledger seed published ${String(parsed.outcomeEventsPublished)} outcome events`,
      );
    }
  }

  /** Drain both queues the way the golden path does: poll until both are empty. */
  async function drain(): Promise<{
    processed: number;
    outcomeProcessed: number;
    batches: number;
  }> {
    let processed = 0;
    let outcomeProcessed = 0;
    let batches = 0;
    for (let poll = 0; poll < 128; poll += 1) {
      const outcome = await service.ingestion.pollOnce(2_000);
      if (outcome.received === 0 && outcome.outcomeReceived === 0) {
        return { processed, outcomeProcessed, batches };
      }
      batches += 1;
      processed += outcome.processed;
      outcomeProcessed += outcome.outcomeProcessed;
      if (outcome.dropped > 0) {
        throw new Error(`the drain dropped ${outcome.dropped} transaction event(s)`);
      }
      if (outcome.outcomeDropped > 0) {
        throw new Error(`the drain dropped ${outcome.outcomeDropped} outcome event(s)`);
      }
    }
    throw new Error("the drain did not finish within 128 polls");
  }

  /** Run `npm run db:seed:simopt` as a subprocess and read its JSON summary. */
  async function seedBaselineCommand(): Promise<{
    created: { policy: boolean; version: boolean };
    version: { id: string; status: string; name: string; description: string | null; configHash: string };
    computedMetrics: { reviewRate: number; badApprovalRate: number; denyRate: number; reviewCostCents: number };
    dataset: { rowCount: number; labeledRows: number; coverage: number };
  }> {
    const cwd = fileURLToPath(new URL("..", import.meta.url));
    const { stdout } = await run(process.execPath, ["--import", "tsx", "src/seed/main.ts"], {
      cwd,
      env: {
        ...process.env,
        CONTROL_DATABASE_URL: controlUrl,
        CLICKHOUSE_URL: clickhouseSettings.url,
        CLICKHOUSE_DATABASE: clickhouseSettings.database,
        ...(clickhouseSettings.username === undefined
          ? {}
          : { CLICKHOUSE_USER: clickhouseSettings.username }),
        ...(clickhouseSettings.password === undefined
          ? {}
          : { CLICKHOUSE_PASSWORD: clickhouseSettings.password }),
      },
      maxBuffer: 16 * 1024 * 1024,
    });
    const trimmed = stdout.trim();
    const start = trimmed.startsWith("{") ? 0 : trimmed.lastIndexOf("\n{");
    if (start < 0) {
      throw new Error(`simopt seed printed no summary: ${stdout}`);
    }
    return JSON.parse(trimmed.slice(start));
  }

  /** The ledger totals the mock peer serves: read from the ledger store in the test. */
  async function ledgerDataset(): Promise<LedgerDataset> {
    const [tx, outcomes, employees, merchants, departments, meta] = await Promise.all([
      ledger.query<{
        transactions: number;
        totalAmountCents: string;
        lastTransactionAt: string | null;
      }>(
        `SELECT count(*)::int AS "transactions",
                COALESCE(sum("amountCents"), 0)::bigint AS "totalAmountCents",
                to_char(max("occurredAt"), ${ISO_UTC}) AS "lastTransactionAt"
           FROM "Transaction"`,
      ),
      ledger.query<{ value: number }>('SELECT count(*)::int AS value FROM "transaction_outcomes"'),
      ledger.query<{ value: number }>('SELECT count(*)::int AS value FROM "Employee"'),
      ledger.query<{ value: number }>('SELECT count(*)::int AS value FROM "Merchant"'),
      ledger.query<{ value: number }>('SELECT count(*)::int AS value FROM "Department"'),
      ledger.query<{
        seed: number;
        featureVersion: string;
        fingerprint: string;
        rowCount: number;
        seededAt: string;
      }>(
        `SELECT "seed", "featureVersion", "fingerprint", "rowCount",
                to_char("seededAt", ${ISO_UTC}) AS "seededAt"
           FROM "LedgerMeta" WHERE "id" = 'current'`,
      ),
    ]);

    const record = meta.rows[0];
    return {
      transactions: tx.rows[0]?.transactions ?? 0,
      outcomes: outcomes.rows[0]?.value ?? 0,
      employees: employees.rows[0]?.value ?? 0,
      merchants: merchants.rows[0]?.value ?? 0,
      departments: departments.rows[0]?.value ?? 0,
      totalAmountCents: Number(tx.rows[0]?.totalAmountCents ?? 0),
      seed: record?.seed ?? null,
      featureVersion: record?.featureVersion ?? null,
      fingerprint: record?.fingerprint ?? null,
      rowCount: record?.rowCount ?? null,
      seededAt: record?.seededAt ?? null,
      lastTransactionAt: tx.rows[0]?.lastTransactionAt ?? null,
    };
  }

  /** A ledger peer serving the real totals through its `GET /health` contract. */
  async function startLedgerMock(): Promise<LedgerMock> {
    const server: Server = createServer((request, response) => {
      if (request.url !== "/health") {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { code: "NOT_FOUND", message: "route not found" } }));
        return;
      }
      void ledgerDataset()
        .then((dataset) => {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              ok: true,
              service: "ledger",
              version: "0.1.0",
              database: "up",
              queue: "up",
              dataset,
              stores: [],
            }),
          );
        })
        .catch((error: unknown) => {
          response.writeHead(503, { "content-type": "application/json" });
          response.end(JSON.stringify({ ok: false, error: String(error) }));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    return {
      url: `http://127.0.0.1:${port}`,
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }

  beforeAll(async () => {
    ch = await openTestClickHouse();
    ledger = new Pool({ connectionString: ledgerUrl, max: 2 });
    control = new Pool({ connectionString: controlUrl, max: 2 });
    queue = new Pool({ connectionString: queueUrl, max: 2 });
    await Promise.all([
      ledger.query("SELECT 1"),
      control.query("SELECT 1"),
      queue.query("SELECT 1"),
    ]);

    for (const [pool, table, name] of [
      [ledger, 'public."Transaction"', "LEDGER_TEST_DATABASE_URL"],
      [control, 'public."Policy"', "CONTROL_TEST_DATABASE_URL"],
    ] as const) {
      if (!(await tableExists(pool, table))) {
        throw new Error(`${name} does not have its schema; run the matching db:migrate first`);
      }
    }

    await truncateAll();
    await seedLedger();

    ledgerMock = await startLedgerMock();
    service = buildService(config(), { logger: false });

    // The consumer loop is never started: the drain below is the only consumer,
    // so the counts it reports are exact.
    const drained = await drain();
    if (drained.processed !== SEEDED_TRANSACTIONS) {
      throw new Error(`drain applied ${drained.processed} of ${SEEDED_TRANSACTIONS} events`);
    }
    if (drained.outcomeProcessed !== SEEDED_OUTCOMES) {
      throw new Error(
        `drain applied ${drained.outcomeProcessed} of ${SEEDED_OUTCOMES} outcome events`,
      );
    }

    // The baseline seed command computes the version metrics from analytics.
    const seeded = await seedBaselineCommand();
    if (seeded.created.version !== true) {
      throw new Error("the first simopt seed did not create pv_baseline");
    }

    const [latest] = await ch.executor.query<{ transaction_id: string }>(
      `SELECT transaction_id FROM ${ch.settings.database}.policy_feature_rows FINAL
        ORDER BY occurred_at DESC LIMIT 1`,
    );
    sampleTransactionId = latest?.transaction_id ?? "";
    if (!sampleTransactionId) {
      throw new Error("the drain produced no feature rows");
    }

    const policyResponse = await service.app.inject({
      method: "GET",
      url: `/api/policies/${POLICY_ID}`,
    });
    const policy = (policyResponse.json() as { policy: PolicyRecord }).policy;
    seededBaseline = policy.activeVersion as PolicyVersionRecord;
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await service?.app.close();
    await ledgerMock?.close();
    await ch?.close();
    await Promise.all([ledger?.end(), control?.end(), queue?.end()]);
  });

  it(
    "seeds the baseline once, idempotently, with metrics computed from analytics",
    async () => {
      const second = await seedBaselineCommand();
      expect(second.created).toEqual({ policy: false, version: false });
      expect(second.version).toMatchObject({
        id: BASELINE_VERSION_ID,
        status: "active",
        name: "Baseline",
        description: "Baseline policy for corporate spend.",
        configHash: hashConfig(defaultPolicyConfig),
      });
      expect(round1(second.computedMetrics.reviewRate)).toBe(BASELINE_REVIEW_RATE);
      expect(round1(second.computedMetrics.badApprovalRate)).toBe(BASELINE_BAD_APPROVAL_RATE);
      expect(round1(second.computedMetrics.denyRate)).toBe(BASELINE_DENY_RATE);
      expect(second.computedMetrics.reviewCostCents).toBe(BASELINE_REVIEW_COST_CENTS);
      expect(second.dataset).toMatchObject({
        rowCount: SEEDED_TRANSACTIONS,
        labeledRows: SEEDED_TRANSACTIONS,
        coverage: 1,
      });

      // One policy, one baseline version, pointer to it: the seed did not duplicate.
      const [policies, versions] = await Promise.all([
        control.query<{ count: string }>('SELECT count(*)::text AS count FROM "Policy"'),
        control.query<{ count: string }>('SELECT count(*)::text AS count FROM "PolicyVersion"'),
      ]);
      expect(policies.rows[0]?.count).toBe("1");
      expect(versions.rows[0]?.count).toBe("1");
    },
    SEED_TIMEOUT_MS,
  );

  it("reports health and the summary with the seeded policy and zero lag", async () => {
    const health = await api<HealthBody>("GET", "/health");
    expect(health.status).toBe(200);
    expect(health.body).toMatchObject({
      ok: true,
      control: "up",
      analytics: "up",
      queue: "up",
      featureRows: SEEDED_TRANSACTIONS,
      outcomeRows: SEEDED_OUTCOMES,
      lag: 0,
      outcomeLag: 0,
    });
    expect(health.body.dataset).toMatchObject({
      featureVersion: "features-v1",
      fingerprint: REFERENCE_FINGERPRINT,
      rowCount: SEEDED_TRANSACTIONS,
      labelAsOf: "2026-02-28T23:59:59.999Z",
    });
    expect(health.body.ingest?.processedEventCount).toBe(SEEDED_TRANSACTIONS);
    expect(health.body.outcomeIngest?.processedEventCount).toBe(SEEDED_OUTCOMES);

    const summary = await api<DataSummaryBody>("GET", "/api/data/summary");
    expect(summary.status).toBe(200);
    expect(summary.body.transactions).toMatchObject({
      count: SEEDED_TRANSACTIONS,
      amountCents: TOTAL_AMOUNT_CENTS,
      stories: STORY_TRANSACTIONS,
    });
    expect(summary.body.featureRows).toBe(SEEDED_TRANSACTIONS);
    expect(summary.body.outcomeRows).toBe(SEEDED_OUTCOMES);
    expect(summary.body.lag).toBe(0);
    expect(summary.body.outcomeLag).toBe(0);
    expect(summary.body.outcomeIngest.processedEventCount).toBe(SEEDED_OUTCOMES);
    expect(summary.body.ledger.outcomes).toBe(SEEDED_OUTCOMES);
    expect(summary.body.ledger.status).toBe("up");
    expect(summary.body.policy).toMatchObject({
      id: POLICY_ID,
      name: "Corporate spend policy",
      activeVersion: {
        id: BASELINE_VERSION_ID,
        version: 1,
        name: "Baseline",
        description: "Baseline policy for corporate spend.",
        status: "active",
        configHash: hashConfig(defaultPolicyConfig),
      },
    });
    expect(round1((summary.body.policy?.activeVersion?.metrics as { reviewRate: number }).reviewRate)).toBe(
      BASELINE_REVIEW_RATE,
    );

    // The label coverage the dashboard and the data screen render: every seeded
    // row is matured at the dataset label date, so the read-time derivation over
    // the replica decides all of them.
    expect(summary.body.labels).toMatchObject({
      labelAsOf: "2026-02-28T23:59:59.999Z",
      labeledRows: SEEDED_TRANSACTIONS,
      unknownRows: 0,
      coverage: 1,
    });
    // The story sample: capped at seven, newest occurrence first, each with the
    // label derived from its own observations and the report-only score.
    expect(summary.body.stories).toHaveLength(Math.min(STORY_TRANSACTIONS, STORY_ROW_LIMIT));
    const storyOccurrences = summary.body.stories.map((row) => row.occurredAt);
    expect([...storyOccurrences].sort().reverse()).toEqual(storyOccurrences);
    for (const row of summary.body.stories) {
      expect(["bad", "clean"]).toContain(row.riskOutcome);
      expect(["chargeback", "audit_finding", "manager_override", "assumed_clean"]).toContain(
        row.outcomeSource,
      );
      expect(row.labelMaturedAt).toBe(
        new Date(new Date(row.occurredAt).getTime() + 90 * 86_400_000).toISOString(),
      );
      expect(row.amountCents).toBeGreaterThan(0);
      expect(row.riskScore).toBeGreaterThanOrEqual(0);
    }
    // The story cases the seed makes risky are bad, the cleared one is clean.
    const storyByTransaction = new Map(
      summary.body.stories.map((row) => [row.transactionId, row]),
    );
    expect(storyByTransaction.get("txn_story_gambling")?.riskOutcome).toBe("bad");
    expect(storyByTransaction.get("txn_story_vendor")?.riskOutcome).toBe("clean");
  });

  it("lists and reads the seeded policy", async () => {
    const list = await api<{ policies: PolicyRecord[] }>("GET", "/api/policies");
    expect(list.status).toBe(200);
    expect(list.body.policies).toHaveLength(1);
    expect(list.body.policies[0]).toMatchObject({
      id: POLICY_ID,
      name: "Corporate spend policy",
      activeVersionId: BASELINE_VERSION_ID,
      activeVersion: {
        id: BASELINE_VERSION_ID,
        version: 1,
        name: "Baseline",
        description: "Baseline policy for corporate spend.",
        status: "active",
      },
    });
    expect(list.body.policies[0]).not.toHaveProperty("description");
    expect(list.body.policies[0]?.versions).toHaveLength(1);

    const detail = await api<{ policy: PolicyRecord }>("GET", `/api/policies/${POLICY_ID}`);
    expect(detail.status).toBe(200);
    expect(detail.body.policy.id).toBe(POLICY_ID);
    expect(detail.body.policy.name).toBe("Corporate spend policy");
    expect(detail.body.policy.activeVersion?.name).toBe("Baseline");
    expect(detail.body.policy.activeVersion?.description).toBe(
      "Baseline policy for corporate spend.",
    );
    expect(detail.body.policy.activeVersion?.config).toEqual(defaultPolicyConfig);

    const missing = await api<ErrorEnvelope>("GET", "/api/policies/pol_missing");
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("POLICY_NOT_FOUND");
  });

  it(
    "saves named draft versions with full-dataset metrics and validates the metadata",
    async () => {
      const defaultDraft = await api<{ version: PolicyVersionRecord }>(
        "POST",
        `/api/policies/${POLICY_ID}/versions`,
        {
          config: defaultPolicyConfig,
          name: "  Same config, new label  ",
          description: "  A named draft over the baseline configuration.  ",
        },
      );
      expect(defaultDraft.status).toBe(201);
      expect(defaultDraft.body.version).toMatchObject({
        policyId: POLICY_ID,
        version: 2,
        status: "draft",
        name: "Same config, new label",
        description: "A named draft over the baseline configuration.",
        config: defaultPolicyConfig,
        configHash: hashConfig(defaultPolicyConfig),
      });
      const metrics = defaultDraft.body.version.metrics as {
        total: number;
        reviewRate: number;
        badApprovalRate: number;
        denyRate: number;
        reviewCostCents: number;
        unknown: number;
      };
      expect(metrics.total).toBe(SEEDED_TRANSACTIONS);
      expect(metrics.unknown).toBe(0);
      expect(round1(metrics.reviewRate)).toBe(BASELINE_REVIEW_RATE);
      expect(round1(metrics.badApprovalRate)).toBe(BASELINE_BAD_APPROVAL_RATE);
      expect(round1(metrics.denyRate)).toBe(BASELINE_DENY_RATE);
      expect(metrics.reviewCostCents).toBe(BASELINE_REVIEW_COST_CENTS);

      // A tighter configuration is a third, structurally different draft.
      const tighterDraft = await api<{ version: PolicyVersionRecord }>(
        "POST",
        `/api/policies/${POLICY_ID}/versions`,
        { config: TIGHTER_CONFIG, name: "Tighter cap" },
      );
      expect(tighterDraft.status).toBe(201);
      expect(tighterDraft.body.version).toMatchObject({
        version: 3,
        status: "draft",
        name: "Tighter cap",
        description: null,
        configHash: hashConfig(TIGHTER_CONFIG),
      });

      const invalid = await api<ErrorEnvelope>(
        "POST",
        `/api/policies/${POLICY_ID}/versions`,
        {
          config: {
            ...defaultPolicyConfig,
            limits: { ...defaultPolicyConfig.limits, perTransactionCents: 1 },
          },
          name: "Invalid config",
        },
      );
      expect(invalid.status).toBe(400);
      expect(invalid.body.error.code).toBe("INVALID_PAYLOAD");
      expect(Array.isArray(invalid.body.error.details)).toBe(true);

      // Version metadata is required/bounded, and a rejected attempt writes nothing.
      for (const payload of [
        { config: defaultPolicyConfig },
        { config: defaultPolicyConfig, name: "   " },
        { config: defaultPolicyConfig, name: "n".repeat(81) },
        { config: defaultPolicyConfig, name: "Draft", description: "d".repeat(501) },
      ]) {
        const rejected = await api<ErrorEnvelope>(
          "POST",
          `/api/policies/${POLICY_ID}/versions`,
          payload,
        );
        expect(rejected.status).toBe(400);
        expect(rejected.body.error.code).toBe("INVALID_PAYLOAD");
      }

      const unknown = await api<ErrorEnvelope>("POST", "/api/policies/pol_missing/versions", {
        config: defaultPolicyConfig,
        name: "Draft",
      });
      expect(unknown.status).toBe(404);
      expect(unknown.body.error.code).toBe("POLICY_NOT_FOUND");

      // The invalid attempt created nothing: the next version is still 3.
      const policy = await api<{ policy: PolicyRecord }>("GET", `/api/policies/${POLICY_ID}`);
      expect(policy.body.policy.versions.map((version) => version.version)).toEqual([3, 2, 1]);
    },
    SIMULATION_TIMEOUT_MS,
  );

  it("compares versions structurally", async () => {
    const compare = await api<{
      from: { id: string; version: number; status: string; metrics: unknown };
      to: { id: string; version: number; status: string; metrics: unknown };
      diffs: { path: string; before: unknown; after: unknown; direction: string }[];
    }>("GET", `/api/policies/${POLICY_ID}/compare?from=1&to=3`);

    expect(compare.status).toBe(200);
    expect(compare.body.from.version).toBe(1);
    expect(compare.body.to.version).toBe(3);
    expect(compare.body.diffs).toContainEqual(
      expect.objectContaining({
        path: "limits.perTransactionCents",
        before: defaultPolicyConfig.limits.perTransactionCents,
        after: TIGHTER_CONFIG.limits.perTransactionCents,
        direction: "tighter",
      }),
    );

    const invalid = await api<ErrorEnvelope>(
      "GET",
      `/api/policies/${POLICY_ID}/compare?from=abc&to=1`,
    );
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.code).toBe("INVALID_QUERY");

    const unknown = await api<ErrorEnvelope>(
      "GET",
      `/api/policies/${POLICY_ID}/compare?from=1&to=9`,
    );
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe("POLICY_VERSION_NOT_FOUND");
  });

  it("activates drafts through the lifecycle and keeps version data immutable", async () => {
    const v2 = seededBaseline.version + 1;
    const policyBefore = await api<{ policy: PolicyRecord }>("GET", `/api/policies/${POLICY_ID}`);
    const draft = policyBefore.body.policy.versions.find((version) => version.version === v2);
    expect(draft).toBeDefined();

    const activated = await api<{ policy: PolicyRecord }>(
      "POST",
      `/api/policies/${POLICY_ID}/activate`,
      { versionId: draft?.id },
    );
    expect(activated.status).toBe(200);
    expect(activated.body.policy.activeVersionId).toBe(draft?.id);
    expect(
      activated.body.policy.versions.find((version) => version.id === draft?.id)?.status,
    ).toBe("active");
    expect(
      activated.body.policy.versions.find((version) => version.id === BASELINE_VERSION_ID)?.status,
    ).toBe("archived");

    // The activated draft's version metadata, configuration, hash, and metrics are unchanged.
    const activatedDraft = activated.body.policy.versions.find((version) => version.id === draft?.id);
    expect(activatedDraft).toMatchObject({
      name: "Same config, new label",
      description: "A named draft over the baseline configuration.",
      config: defaultPolicyConfig,
      configHash: hashConfig(defaultPolicyConfig),
      metrics: draft?.metrics,
    });
    // Activation never writes the stable policy name.
    expect(activated.body.policy.name).toBe("Corporate spend policy");

    // The already-active version is idempotent.
    const again = await api<{ policy: PolicyRecord }>(
      "POST",
      `/api/policies/${POLICY_ID}/activate`,
      { versionId: draft?.id },
    );
    expect(again.status).toBe(200);
    expect(again.body.policy.activeVersionId).toBe(draft?.id);
    expect(
      again.body.policy.versions.map((version) => [version.id, version.status]),
    ).toEqual(activated.body.policy.versions.map((version) => [version.id, version.status]));

    // Archived is terminal.
    const archived = await api<ErrorEnvelope>(
      "POST",
      `/api/policies/${POLICY_ID}/activate`,
      { versionId: BASELINE_VERSION_ID },
    );
    expect(archived.status).toBe(400);
    expect(archived.body.error.code).toBe("VERSION_NOT_ACTIVATABLE");

    const unknownVersion = await api<ErrorEnvelope>(
      "POST",
      `/api/policies/${POLICY_ID}/activate`,
      { versionId: "pv_missing" },
    );
    expect(unknownVersion.status).toBe(404);
    expect(unknownVersion.body.error.code).toBe("POLICY_VERSION_NOT_FOUND");

    const unknownPolicy = await api<ErrorEnvelope>(
      "POST",
      "/api/policies/pol_missing/activate",
      { versionId: BASELINE_VERSION_ID },
    );
    expect(unknownPolicy.status).toBe(404);
    expect(unknownPolicy.body.error.code).toBe("POLICY_NOT_FOUND");

    // A version of another policy cannot be activated through this one.
    await control.query(
      `INSERT INTO "Policy" ("id", "name", "createdAt") VALUES ('pol_other', 'Other policy', now())`,
    );
    await control.query(
      `INSERT INTO "PolicyVersion" ("id", "policyId", "version", "name", "description", "config", "configHash", "status", "createdAt")
       VALUES ('pv_other', 'pol_other', 1, 'Other', 'Other policy draft', '{}'::jsonb, 'other-hash', 'draft', now())`,
    );
    const crossPolicy = await api<ErrorEnvelope>(
      "POST",
      `/api/policies/${POLICY_ID}/activate`,
      { versionId: "pv_other" },
    );
    expect(crossPolicy.status).toBe(400);
    expect(crossPolicy.body.error.code).toBe("VERSION_NOT_IN_POLICY");

    // Activate the tighter draft: the previous active is archived.
    const tighter = await api<{ policy: PolicyRecord }>("GET", `/api/policies/${POLICY_ID}`);
    const v3 = tighter.body.policy.versions.find((version) => version.version === 3);
    const final = await api<{ policy: PolicyRecord }>(
      "POST",
      `/api/policies/${POLICY_ID}/activate`,
      { versionId: v3?.id },
    );
    expect(final.status).toBe(200);
    expect(final.body.policy.activeVersionId).toBe(v3?.id);
    expect(
      final.body.policy.versions.find((version) => version.id === draft?.id)?.status,
    ).toBe("archived");

    // The seeded baseline itself was never rewritten by all this.
    const seededNow = final.body.policy.versions.find(
      (version) => version.id === BASELINE_VERSION_ID,
    );
    expect(seededNow).toMatchObject({
      name: seededBaseline.name,
      description: seededBaseline.description,
      config: seededBaseline.config,
      configHash: seededBaseline.configHash,
      metrics: seededBaseline.metrics,
      status: "archived",
    });
  }, SIMULATION_TIMEOUT_MS);

  it(
    "simulates the seeded baseline over 30,010 rows with the documented metrics",
    async () => {
      const simulation = await api<SimulationBody>("POST", "/api/simulate", {
        policyVersionId: BASELINE_VERSION_ID,
        from: "2025-01-01T00:00:00.000Z",
        to: "2025-11-30T23:59:59.999Z",
      });

      expect(simulation.status).toBe(200);
      expect(simulation.body.policyVersion).toEqual({
        id: BASELINE_VERSION_ID,
        version: 1,
        status: "archived",
      });
      expect(simulation.body.decisions).toHaveLength(SEEDED_TRANSACTIONS);
      expect(simulation.body.metrics.total).toBe(SEEDED_TRANSACTIONS);
      expect(simulation.body.metrics.unknown).toBe(0);
      expect(round1(simulation.body.metrics.reviewRate)).toBe(BASELINE_REVIEW_RATE);
      expect(round1(simulation.body.metrics.badApprovalRate)).toBe(BASELINE_BAD_APPROVAL_RATE);
      expect(round1(simulation.body.metrics.denyRate)).toBe(BASELINE_DENY_RATE);
      expect(simulation.body.metrics.reviewCostCents).toBe(BASELINE_REVIEW_COST_CENTS);
      expect(simulation.body.dataset).toMatchObject({
        featureVersion: "features-v1",
        fingerprint: REFERENCE_FINGERPRINT,
        rows: SEEDED_TRANSACTIONS,
        from: "2025-01-01T00:00:00.000Z",
        to: "2025-11-30T23:59:59.999Z",
        labelAsOf: "2026-02-28T23:59:59.999Z",
        labeledRows: SEEDED_TRANSACTIONS,
        unknownRows: 0,
        coverage: 1,
      });
      expect(simulation.body.dataset.ingest.processedEventCount).toBe(SEEDED_TRANSACTIONS);
      expect(simulation.body.dataset.lag).toBe(0);
      // The label view was derived from a caught-up replica, and the response says so.
      expect(simulation.body.dataset.outcomeIngest.processedEventCount).toBe(SEEDED_OUTCOMES);
      expect(simulation.body.dataset.outcomeLag).toBe(0);
      expect(simulation.body.flips.total).toBe(0);

      // A compact decision carries the identity, action, label, and score fields.
      const decision = simulation.body.decisions[0];
      expect(decision).toMatchObject({
        transactionId: expect.any(String),
        occurredAt: expect.any(String),
        amountCents: expect.any(Number),
        employeeName: expect.any(String),
        merchantName: expect.any(String),
        action: expect.stringMatching(/^(allow|review|deny)$/),
        riskOutcome: expect.stringMatching(/^(bad|clean|unknown)$/),
        riskScore: expect.any(Number),
      });

      // The reference label distribution, derived at read time from the replica:
      // 5,400 bad rows and 24,610 assumed/observed clean ones, no unknowns.
      const labels = { bad: 0, clean: 0, unknown: 0 };
      for (const row of simulation.body.decisions) labels[row.riskOutcome] += 1;
      expect(labels).toEqual({ bad: BAD_LABELS, clean: CLEAN_LABELS, unknown: 0 });
      const badSources = new Set(
        simulation.body.decisions
          .filter((row) => row.riskOutcome === "bad")
          .map((row) => row.outcomeSource),
      );
      expect([...badSources].sort()).toEqual(["audit_finding", "chargeback"]);
    },
    SIMULATION_TIMEOUT_MS,
  );

  it(
    "simulates a candidate against the baseline and is deterministic",
    async () => {
      const policy = await api<{ policy: PolicyRecord }>("GET", `/api/policies/${POLICY_ID}`);
      const v3 = policy.body.policy.versions.find((version) => version.version === 3);
      expect(v3).toBeDefined();

      const request = {
        policyVersionId: v3?.id,
        baselineVersionId: BASELINE_VERSION_ID,
      };
      const first = await api<SimulationBody>("POST", "/api/simulate", request);
      expect(first.status).toBe(200);

      expect(first.body.decisions).toHaveLength(SEEDED_TRANSACTIONS);
      expect(first.body.baselineVersion).toEqual({
        id: BASELINE_VERSION_ID,
        version: 1,
        status: "archived",
      });
      expect(round1(first.body.baselineMetrics?.reviewRate ?? 0)).toBe(BASELINE_REVIEW_RATE);
      expect(first.body.metrics.total).toBe(SEEDED_TRANSACTIONS);
      expect(first.body.flips.total).toBeGreaterThan(0);
      expect(first.body.flips.sample.length).toBeLessThanOrEqual(50);
      expect(first.body.flips.toAllow + first.body.flips.toReview + first.body.flips.toDeny).toBe(
        first.body.flips.total,
      );

      const second = await api<SimulationBody>("POST", "/api/simulate", request);
      expect(second.status).toBe(200);
      expect(second.body.metrics).toEqual(first.body.metrics);
      expect(second.body.flips).toEqual(first.body.flips);
      expect(second.body.decisions[0]).toEqual(first.body.decisions[0]);
      expect(second.body.decisions[second.body.decisions.length - 1]).toEqual(
        first.body.decisions[first.body.decisions.length - 1],
      );
    },
    SIMULATION_TIMEOUT_MS,
  );

  it(
    "honors the asOf cutoff and returns an empty result for an empty range",
    async () => {
      const cutoff = await api<SimulationResponse>("POST", "/api/simulate", {
        policyVersionId: BASELINE_VERSION_ID,
        asOf: "2025-06-30T23:59:59.999Z",
      });
      expect(cutoff.status).toBe(200);
      expect(cutoff.body.metrics.total).toBe(cutoff.body.dataset.rows);
      expect(cutoff.body.metrics.total).toBeLessThan(SEEDED_TRANSACTIONS);
      expect(cutoff.body.metrics.total).toBeGreaterThan(0);

      const empty = await api<SimulationResponse>("POST", "/api/simulate", {
        policyVersionId: BASELINE_VERSION_ID,
        from: "2020-01-01T00:00:00.000Z",
        to: "2020-01-02T00:00:00.000Z",
      });
      expect(empty.status).toBe(200);
      expect(empty.body.decisions).toEqual([]);
      expect(empty.body.metrics.total).toBe(0);
      expect(empty.body.dataset.rows).toBe(0);
    },
    SIMULATION_TIMEOUT_MS,
  );

  it("returns the documented simulation errors", async () => {
    const invalidPayload = await api<ErrorEnvelope>("POST", "/api/simulate", {});
    expect(invalidPayload.status).toBe(400);
    expect(invalidPayload.body.error.code).toBe("INVALID_PAYLOAD");

    const invalidDate = await api<ErrorEnvelope>("POST", "/api/simulate", {
      policyVersionId: BASELINE_VERSION_ID,
      from: "not-a-date",
    });
    expect(invalidDate.status).toBe(400);
    expect(invalidDate.body.error.code).toBe("INVALID_DATE");

    const invalidRange = await api<ErrorEnvelope>("POST", "/api/simulate", {
      policyVersionId: BASELINE_VERSION_ID,
      from: "2025-06-01T00:00:00.000Z",
      to: "2025-05-01T00:00:00.000Z",
    });
    expect(invalidRange.status).toBe(400);
    expect(invalidRange.body.error.code).toBe("INVALID_RANGE");

    const unknownVersion = await api<ErrorEnvelope>("POST", "/api/simulate", {
      policyVersionId: "pv_missing",
    });
    expect(unknownVersion.status).toBe(404);
    expect(unknownVersion.body.error.code).toBe("POLICY_VERSION_NOT_FOUND");

    const unknownBaseline = await api<ErrorEnvelope>("POST", "/api/simulate", {
      policyVersionId: BASELINE_VERSION_ID,
      baselineVersionId: "pv_missing",
    });
    expect(unknownBaseline.status).toBe(404);
    expect(unknownBaseline.body.error.code).toBe("BASELINE_VERSION_NOT_FOUND");
  });

  it("evaluates one transaction with its full explanation and label provenance", async () => {
    const evaluated = await api<{
      row: Record<string, unknown>;
      decision: { action: string; evaluations: unknown[] };
      policyVersion: { id: string; version: number; status: string };
    }>(
      "GET",
      `/api/evaluate?policyVersionId=${BASELINE_VERSION_ID}&transactionId=${sampleTransactionId}`,
    );

    expect(evaluated.status).toBe(200);
    expect(evaluated.body.row).toMatchObject({
      transactionId: sampleTransactionId,
      featureVersion: "features-v1",
      amountCents: expect.any(Number),
      riskOutcome: expect.stringMatching(/^(bad|clean|unknown)$/),
      labelMaturedAt: expect.any(String),
      riskScore: expect.any(Number),
    });
    expect("expectedAction" in evaluated.body.row).toBe(false);
    expect(evaluated.body.decision.action).toMatch(/^(allow|review|deny)$/);
    expect(evaluated.body.decision.evaluations.length).toBeGreaterThan(0);
    expect(evaluated.body.policyVersion.id).toBe(BASELINE_VERSION_ID);

    const missing = await api<ErrorEnvelope>(
      "GET",
      `/api/evaluate?policyVersionId=${BASELINE_VERSION_ID}`,
    );
    expect(missing.status).toBe(400);
    expect(missing.body.error.code).toBe("INVALID_QUERY");

    const unknownTransaction = await api<ErrorEnvelope>(
      "GET",
      `/api/evaluate?policyVersionId=${BASELINE_VERSION_ID}&transactionId=txn_missing`,
    );
    expect(unknownTransaction.status).toBe(404);
    expect(unknownTransaction.body.error.code).toBe("TRANSACTION_NOT_FOUND");

    const unknownVersion = await api<ErrorEnvelope>(
      "GET",
      `/api/evaluate?policyVersionId=pv_missing&transactionId=${sampleTransactionId}`,
    );
    expect(unknownVersion.status).toBe(404);
    expect(unknownVersion.body.error.code).toBe("POLICY_VERSION_NOT_FOUND");
  });

  it("evaluates a hypothetical transaction without persisting a feature row", async () => {
    const countRows = async (): Promise<number> => {
      const [row] = await ch.executor.query<{ rows: number | string }>(
        `SELECT count() AS rows FROM ${ch.settings.database}.policy_feature_rows FINAL`,
      );
      return Number(row?.rows);
    };

    const occurredAt = new Date("2025-03-01T23:30:00.000Z"); // Saturday, after hours
    const hypotheticalContext = {
      transactionId: "hyp_integration_1",
      occurredAt: occurredAt.toISOString(),
      employeeId: "emp_hyp",
      employeeName: "Hypothetical Employee",
      departmentId: "dep_hyp",
      departmentName: "Hypothetical Department",
      seniority: "senior",
      employeeCountry: "US",
      merchantId: "mer_hyp",
      merchantName: "Hypothetical Merchant",
      merchantCategory: "gambling",
      merchantCountry: "US",
      approvedVendor: false,
      amountCents: 48_000,
      currency: "USD",
      ...timeFeatures(occurredAt),
      employeeDailySpendCents: 48_000,
      employeeMonthlySpendCents: 120_000,
      departmentMonthlySpendCents: 8_400_000,
      employeeCategoryMonthlySpendCents: 48_000,
      employeeTxnCount24h: 1,
      employeeTxnCount7d: 4,
      employeeMerchantTxnCount30d: 9,
      duplicateCount48h: 0,
      amountZscore: 0.4,
      isNewMerchant: false,
      countryMismatch: false,
      isStory: false,
    };

    const before = await countRows();
    const evaluated = await api<{
      decision: { action: string; evaluations: unknown[]; matched: { id: string }[] };
      policyVersion: { id: string; version: number; status: string };
    }>("POST", "/api/evaluate", {
      policyVersionId: BASELINE_VERSION_ID,
      context: hypotheticalContext,
    });

    expect(evaluated.status).toBe(200);
    expect(evaluated.body.policyVersion.id).toBe(BASELINE_VERSION_ID);
    // The blocked category wins over the near-cap and after-hours reviews.
    expect(evaluated.body.decision.action).toBe("deny");
    expect(evaluated.body.decision.evaluations).toHaveLength(12);
    expect(evaluated.body.decision.matched.map((hit) => hit.id)).toContain("rule.blocked_category");

    // Nothing was written: the analytics row count is unchanged and the
    // hypothetical transaction id is still unknown to the stored-row path.
    expect(await countRows()).toBe(before);
    const missing = await api<ErrorEnvelope>(
      "GET",
      `/api/evaluate?policyVersionId=${BASELINE_VERSION_ID}&transactionId=${hypotheticalContext.transactionId}`,
    );
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("TRANSACTION_NOT_FOUND");

    // Labels are not accepted, and an unknown version is the 404.
    const labelled = await api<ErrorEnvelope>("POST", "/api/evaluate", {
      policyVersionId: BASELINE_VERSION_ID,
      context: { ...hypotheticalContext, riskOutcome: "bad" },
    });
    expect(labelled.status).toBe(400);
    expect(labelled.body.error.code).toBe("INVALID_PAYLOAD");

    const unknown = await api<ErrorEnvelope>("POST", "/api/evaluate", {
      policyVersionId: "pv_missing",
      context: hypotheticalContext,
    });
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe("POLICY_VERSION_NOT_FOUND");
  });

  it(
    "optimizes with the documented default numbers and is deterministic",
    async () => {
      const first = await api<OptimizationBody>("POST", "/api/optimize", {
        baselineVersionId: BASELINE_VERSION_ID,
      });

      expect(first.status).toBe(200);
      expect(first.body.budget.evaluations).toBe(OPTIMIZER_EVALUATIONS);
      expect(first.body.feasibility.feasible).toBe(true);
      expect(first.body.feasibility.violations).toEqual([]);
      expect(round1(first.body.baseline.all.reviewRate)).toBe(BASELINE_REVIEW_RATE);
      expect(round1(first.body.baseline.all.badApprovalRate)).toBe(BASELINE_BAD_APPROVAL_RATE);
      expect(round1(first.body.baseline.all.denyRate)).toBe(BASELINE_DENY_RATE);
      expect(round1(first.body.candidate.all.reviewRate)).toBe(OPTIMIZER_REVIEW_RATE);
      expect(round1(first.body.candidate.all.badApprovalRate)).toBe(
        OPTIMIZER_BAD_APPROVAL_RATE,
      );
      expect(round1(first.body.candidate.all.denyRate)).toBe(OPTIMIZER_DENY_RATE);
      expect(first.body.score.baseline).toBe(100);
      expect(Math.round(first.body.score.candidate * 10) / 10).toBe(35.2);
      // The target contract defaults to manual approvals with the documented caps.
      expect(first.body).toMatchObject({
        target: "review_rate",
        badApprovalMeasure: "rate",
        maxReviewRateRelative: 0.05,
        maxBadApprovalRelative: 0.05,
        maxFalseRejectionDelta: 0.01,
        maxDenyRateDelta: 0.01,
        minReviewReduction: 0.2,
        minObjectiveReduction: 0.1,
      });
      expect(first.body.feasibility.minTargetReduction).toBe(0.2);
      expect(first.body.targetMetrics.all.baseline).toBe(first.body.baseline.all.reviewRate);
      expect(first.body.targetMetrics.all.candidate).toBe(first.body.candidate.all.reviewRate);
      expect(first.body.targetMetrics.train.reduction).toBeCloseTo(
        first.body.feasibility.trainReviewReduction,
        10,
      );
      expect(first.body.policyDiffs).toHaveLength(3);
      expect(first.body.selectedKnobIds).toEqual([
        "rules.afterHours",
        "rules.weekend",
        "rules.newMerchant",
      ]);
      expect(first.body.algorithmVersion).toBe("coordinate-hill-climb@2");
      expect(first.body.dataset).toMatchObject({
        featureVersion: "features-v1",
        fingerprint: REFERENCE_FINGERPRINT,
        rows: SEEDED_TRANSACTIONS,
        labelAsOf: "2026-02-28T23:59:59.999Z",
        labeledRows: SEEDED_TRANSACTIONS,
        unknownRows: 0,
        coverage: 1,
      });
      expect(first.body.dataset.ingest.processedEventCount).toBe(SEEDED_TRANSACTIONS);
      expect(first.body.dataset.lag).toBe(0);
      expect(first.body.dataset.outcomeIngest.processedEventCount).toBe(SEEDED_OUTCOMES);
      expect(first.body.dataset.outcomeLag).toBe(0);

      const second = await api<OptimizationBody>("POST", "/api/optimize", {
        baselineVersionId: BASELINE_VERSION_ID,
      });
      expect(second.status).toBe(200);
      expect(second.body.candidate.hash).toBe(first.body.candidate.hash);
      expect(second.body.candidate.all).toEqual(first.body.candidate.all);
      expect(second.body.history).toEqual(first.body.history);
      expect(second.body.policyDiffs).toEqual(first.body.policyDiffs);
    },
    OPTIMIZATION_TIMEOUT_MS,
  );

  it(
    "optimizes a non-review target on the seeded dataset",
    async () => {
      const response = await api<OptimizationBody>("POST", "/api/optimize", {
        baselineVersionId: BASELINE_VERSION_ID,
        target: "review_cost",
      });

      expect(response.status).toBe(200);
      expect(response.body.target).toBe("review_cost");
      expect(response.body.badApprovalMeasure).toBe("rate");
      expect(response.body.feasibility.feasible).toBe(true);
      expect(response.body.feasibility.violations).toEqual([]);
      expect(response.body.targetMetrics.all.baseline).toBe(
        response.body.baseline.all.reviewCostCents,
      );
      expect(response.body.targetMetrics.all.candidate).toBe(
        response.body.candidate.all.reviewCostCents,
      );
      // The review-cost target keeps the review minimum out and uses the 10% objective one.
      expect(response.body.feasibility.minTargetReduction).toBe(0.1);
      expect(Math.round(response.body.score.candidate * 10) / 10).toBe(
        Math.round(
          (response.body.candidate.all.reviewCostCents /
            response.body.baseline.all.reviewCostCents) *
            1000,
        ) / 10,
      );
      expect(response.body.policyDiffs).toHaveLength(3);
    },
    OPTIMIZATION_TIMEOUT_MS,
  );

  it(
    "returns the documented optimization errors",
    async () => {
      const unknown = await api<ErrorEnvelope>("POST", "/api/optimize", {
        baselineVersionId: "pv_missing",
      });
      expect(unknown.status).toBe(404);
      expect(unknown.body.error.code).toBe("POLICY_VERSION_NOT_FOUND");

      const invalidBudget = await api<ErrorEnvelope>("POST", "/api/optimize", {
        baselineVersionId: BASELINE_VERSION_ID,
        maxEvaluations: 601,
      });
      expect(invalidBudget.status).toBe(400);
      expect(invalidBudget.body.error.code).toBe("INVALID_PAYLOAD");

      const noKnobs = await api<ErrorEnvelope>("POST", "/api/optimize", {
        baselineVersionId: BASELINE_VERSION_ID,
        knobIds: ["rules.unknown"],
      });
      expect(noKnobs.status).toBe(400);
      expect(noKnobs.body.error.code).toBe("NO_KNOBS_SELECTED");

      const immature = await api<ErrorEnvelope>("POST", "/api/optimize", {
        baselineVersionId: BASELINE_VERSION_ID,
        labelAsOf: "2025-01-15T00:00:00.000Z",
      });
      expect(immature.status).toBe(422);
      expect(immature.body.error.code).toBe("INSUFFICIENT_LABELED_DATA");
    },
    OPTIMIZATION_TIMEOUT_MS,
  );

  it("reports the activated version as the summary's active policy", async () => {
    const summary = await api<DataSummaryBody>("GET", "/api/data/summary");
    expect(summary.status).toBe(200);
    expect(summary.body.policy?.activeVersion?.version).toBe(3);
    expect(summary.body.policy?.activeVersion?.status).toBe("active");
    expect(summary.body.policy?.activeVersion?.configHash).toBe(hashConfig(TIGHTER_CONFIG));
  });

  it("keeps the analytics store's state intact for the suite's final assertions", async () => {
    // A sanity check directly against ClickHouse: one row per transaction after
    // `FINAL`, the reference fingerprint, and the seeded label date the API
    // reported.
    const [counts] = await ch.executor.query<{ rows: number | string; distinct: number | string }>(
      `SELECT count() AS rows, uniqExact(transaction_id) AS distinct
         FROM ${ch.settings.database}.policy_feature_rows FINAL`,
    );
    expect(Number(counts?.rows)).toBe(SEEDED_TRANSACTIONS);
    expect(Number(counts?.distinct)).toBe(SEEDED_TRANSACTIONS);

    const metadata = datasetMetadataFrom(
      await readDatasetAggregate({ executor: ch.executor, database: ch.settings.database }),
    );
    expect(metadata).toMatchObject({
      fingerprint: REFERENCE_FINGERPRINT,
      rowCount: SEEDED_TRANSACTIONS,
      labelAsOf: DEFAULT_LABEL_AS_OF.toISOString(),
    });

    // The outcome replica the label view derives from: one logical row per
    // source observation, and a caught-up outcome watermark.
    const [outcomes] = await ch.executor.query<{ rows: number | string; distinct: number | string }>(
      `SELECT count() AS rows, uniqExact(outcome_id) AS distinct
         FROM ${ch.settings.database}.transaction_outcomes FINAL`,
    );
    expect(Number(outcomes?.rows)).toBe(SEEDED_OUTCOMES);
    expect(Number(outcomes?.distinct)).toBe(SEEDED_OUTCOMES);
    const outcomeWatermark = await readOutcomeWatermark({
      executor: ch.executor,
      database: ch.settings.database,
    });
    expect(outcomeWatermark.processedEventCount).toBe(SEEDED_OUTCOMES);

    // The stored baseline metrics are the ones the simulation recomputed.
    const { rows: seeded } = await control.query<{ metrics: { reviewRate: number } }>(
      'SELECT "metrics" FROM "PolicyVersion" WHERE "id" = $1',
      [BASELINE_VERSION_ID],
    );
    expect(round1(seeded[0]?.metrics.reviewRate ?? 0)).toBe(BASELINE_REVIEW_RATE);
  });
});
