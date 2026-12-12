/**
 * Simulation, evaluation, and optimization route contract (task 4.7).
 *
 * The routes run against injected fakes, so this suite pins the HTTP contract —
 * payload validation, sentinel errors, response shapes, and the pipeline fields —
 * without a database. The demo numbers and the real stores are covered by
 * `src/api.integration.test.ts`.
 */

import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { timeFeatures } from "@spendlab/domain/features";
import { defaultPolicyConfig, type PolicyConfig } from "@spendlab/domain/policy";
import type { AnalyticsStats } from "../analytics/stats.js";
import {
  registerErrorEnvelope,
  type ErrorEnvelope,
} from "../http/errors.js";
import type { LedgerRead } from "../ledger/client.js";
import type { PolicyVersionRow } from "../policies/types.js";
import { makeFeatureMeta, makeFeatureRow } from "../test-fixtures.js";
import type { HypotheticalEvaluationResponse } from "./hypothetical.js";
import type { AnalyticsReader, FeatureMetaRow, FeatureRow, OutcomeRow } from "./types.js";
import {
  EVALUATE_PATH,
  OPTIMIZE_PATH,
  SIMULATE_PATH,
  registerSimRoutes,
  type OptimizationBody,
  type SimulationBody,
} from "./routes.js";

const BASELINE: PolicyVersionRow = {
  id: "pv_baseline",
  version: 1,
  status: "active",
  config: defaultPolicyConfig,
};

const LOOSE_CONFIG: PolicyConfig = {
  ...defaultPolicyConfig,
  limits: { ...defaultPolicyConfig.limits, perTransactionCents: 100_000 },
};

const LOOSE: PolicyVersionRow = {
  id: "pv_loose",
  version: 2,
  status: "draft",
  config: LOOSE_CONFIG,
};

const STATS: AnalyticsStats = {
  featureRows: 2,
  outcomeRows: 1,
  dataset: {
    featureVersion: "features-v1",
    fingerprint: "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb",
    seed: 1337,
    rowCount: 2,
    lastTransactionAt: "2025-03-04T12:00:00.000Z",
    labelAsOf: "2026-02-28T23:59:59.999Z",
    riskEngineVersion: "risk-engine-sim@1",
    calibration: null,
    updatedAt: "2026-01-02T03:04:05.000Z",
  },
  ingest: {
    lastProcessedEventAt: "2025-03-04T12:00:01.000Z",
    processedEventCount: 2,
    lastEventId: "event-last",
    updatedAt: "2026-01-02T03:04:05.000Z",
  },
  outcomeIngest: {
    lastProcessedEventAt: "2025-03-04T12:00:01.000Z",
    processedEventCount: 1,
    lastEventId: "event-outcome-last",
    updatedAt: "2026-01-02T03:04:05.000Z",
  },
  transactions: {
    count: 2,
    amountCents: 61_000,
    firstAt: "2025-03-03T12:00:00.000Z",
    lastAt: "2025-03-04T12:00:00.000Z",
    stories: 0,
  },
};

const LEDGER_UP: LedgerRead = {
  status: "up",
  totals: {
    transactions: 2,
    outcomes: 1,
    employees: 1,
    merchants: 1,
    departments: 1,
    totalAmountCents: 61_000,
    seed: 1337,
    featureVersion: "features-v1",
    fingerprint: STATS.dataset?.fingerprint ?? null,
    rowCount: 2,
    seededAt: "2026-01-02T03:04:05.000Z",
    lastTransactionAt: "2025-03-04T12:00:00.000Z",
  },
};

const ROWS: FeatureRow[] = [
  makeFeatureRow({ transactionId: "txn_small", amountCents: 1_000 }),
  makeFeatureRow({
    transactionId: "txn_large",
    occurredAt: new Date("2025-03-04T12:00:00.000Z"),
    amountCents: 60_000,
  }),
];

/**
 * The replica the fake reads: `txn_large` carries a chargeback observed at its
 * maturity (90 days after it occurred), which is what makes it `bad` at the
 * dataset label date; `txn_small` has no observation and is assumed clean.
 */
const OUTCOMES: OutcomeRow[] = [
  {
    outcomeId: "oe_txn_large",
    transactionId: "txn_large",
    source: "chargeback",
    outcome: "bad",
    riskType: "amount",
    observedAt: new Date("2025-06-02T12:00:00.000Z"),
    amountCents: 60_000,
  },
];

interface FakeAnalyticsOptions {
  rows?: FeatureRow[];
  outcomes?: OutcomeRow[];
  meta?: FeatureMetaRow;
  loadError?: Error;
  findRow?: FeatureRow | null;
  findError?: Error;
}

function makeAnalytics(options: FakeAnalyticsOptions = {}): AnalyticsReader {
  const rows = options.rows ?? ROWS;
  const outcomes = options.outcomes ?? OUTCOMES;
  const lastTransactionAt = rows.reduce<Date | null>(
    (latest, row) => (latest === null || row.occurredAt > latest ? row.occurredAt : latest),
    null,
  );
  const meta =
    options.meta ?? makeFeatureMeta({ rowCount: rows.length, lastTransactionAt });
  return {
    configured: true,
    envVar: "CLICKHOUSE_URL",
    async getFeatureMeta() {
      return meta;
    },
    async findFeatureMeta() {
      return meta;
    },
    async loadFeatureRows(query = {}) {
      if (options.loadError) throw options.loadError;
      const asOf = query.asOf ?? meta.lastTransactionAt ?? new Date();
      const upper = Math.min((query.to ?? asOf).getTime(), asOf.getTime());
      const from = query.from?.getTime() ?? Number.NEGATIVE_INFINITY;
      return {
        meta,
        rows: rows.filter(
          (row) => row.occurredAt.getTime() >= from && row.occurredAt.getTime() <= upper,
        ),
      };
    },
    async findFeatureRow(transactionId) {
      if (options.findError) throw options.findError;
      if (options.findRow !== undefined) return options.findRow;
      return rows.find((row) => row.transactionId === transactionId) ?? null;
    },
    async loadOutcomeRows() {
      return outcomes;
    },
    async findOutcomeRows(transactionId) {
      return outcomes.filter((outcome) => outcome.transactionId === transactionId);
    },
    async close() {},
  };
}

function makePolicies(
  versions: Record<string, PolicyVersionRow | null> = {
    pv_baseline: BASELINE,
    pv_loose: LOOSE,
  },
  options: { configured?: boolean } = {},
) {
  return {
    configured: options.configured ?? true,
    async getVersion(id: string): Promise<PolicyVersionRow | null> {
      return versions[id] ?? null;
    },
  };
}

interface FakeStats {
  reader: { read(): Promise<AnalyticsStats> };
  reads: number;
}

function makeStats(result: AnalyticsStats | Error = STATS): FakeStats {
  const fake: FakeStats = {
    reads: 0,
    reader: {
      async read() {
        fake.reads += 1;
        if (result instanceof Error) throw result;
        return result;
      },
    },
  };
  return fake;
}

interface FakeLedger {
  ledger: { read(): Promise<LedgerRead> };
  reads: number;
}

function makeLedger(result: LedgerRead = LEDGER_UP): FakeLedger {
  const fake: FakeLedger = {
    reads: 0,
    ledger: {
      async read() {
        fake.reads += 1;
        return result;
      },
    },
  };
  return fake;
}

const apps: FastifyInstance[] = [];

interface BuildOptions {
  policies?: ReturnType<typeof makePolicies>;
  analytics?: AnalyticsReader;
  stats?: FakeStats;
  ledger?: FakeLedger;
}

function buildApp(options: BuildOptions = {}): FastifyInstance {
  const app = Fastify({ logger: false });
  registerErrorEnvelope(app);
  registerSimRoutes(app, {
    policies: options.policies ?? makePolicies(),
    analytics: options.analytics ?? makeAnalytics(),
    stats: (options.stats ?? makeStats()).reader,
    ledger: (options.ledger ?? makeLedger()).ledger,
  });
  apps.push(app);
  return app;
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe("POST /api/simulate", () => {
  it("evaluates every row and reports the dataset plus the pipeline state", async () => {
    const ledger = makeLedger({
      ...LEDGER_UP,
      totals: { ...LEDGER_UP.totals, transactions: 3 },
    });
    const response = await buildApp({ ledger }).inject({
      method: "POST",
      url: SIMULATE_PATH,
      payload: { policyVersionId: "pv_baseline" },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as SimulationBody;
    expect(body.policyVersion).toEqual({ id: "pv_baseline", version: 1, status: "active" });
    expect(body.baselineVersion).toBeNull();
    expect(body.baselineMetrics).toBeNull();
    expect(body.decisions).toHaveLength(2);
    expect(body.decisions[0]).toMatchObject({
      transactionId: "txn_small",
      action: "allow",
      // No observation and matured at the label date: assumed clean.
      riskOutcome: "clean",
      riskType: "none",
      outcomeSource: "assumed_clean",
      labelMaturedAt: "2025-06-01T12:00:00.000Z",
    });
    expect(body.decisions[1]).toMatchObject({
      transactionId: "txn_large",
      action: "deny",
      // Its chargeback is in the replica: derived bad, with its provenance.
      riskOutcome: "bad",
      riskType: "amount",
      outcomeSource: "chargeback",
    });
    expect(body.metrics).toMatchObject({ total: 2, allow: 1, deny: 1, labeled: 2, unknown: 0 });
    expect(body.dataset).toMatchObject({
      featureVersion: "features-v1",
      fingerprint: "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb",
      rows: 2,
      from: null,
      to: null,
      labelAsOf: "2026-02-28T23:59:59.999Z",
      labeledRows: 2,
      unknownRows: 0,
      coverage: 1,
    });
    // The split adds the pipeline state to the dataset block, both streams.
    expect(body.dataset.ingest).toEqual(STATS.ingest);
    expect(body.dataset.lag).toBe(1);
    expect(body.dataset.outcomeIngest).toEqual(STATS.outcomeIngest);
    expect(body.dataset.outcomeLag).toBe(0);
    expect(body.flips).toEqual({ total: 0, toAllow: 0, toReview: 0, toDeny: 0, sample: [] });
  });

  it("reports baseline metrics and the flip summary when a baseline is supplied", async () => {
    const response = await buildApp().inject({
      method: "POST",
      url: SIMULATE_PATH,
      payload: { policyVersionId: "pv_baseline", baselineVersionId: "pv_loose" },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as SimulationBody;
    expect(body.baselineVersion).toEqual({ id: "pv_loose", version: 2, status: "draft" });
    expect(body.baselineMetrics).toMatchObject({ allow: 2, deny: 0 });
    expect(body.metrics).toMatchObject({ allow: 1, deny: 1 });
    expect(body.flips).toEqual({
      total: 1,
      toAllow: 0,
      toReview: 0,
      toDeny: 1,
      sample: [
        expect.objectContaining({
          transactionId: "txn_large",
          amountCents: 60_000,
          from: "allow",
          to: "deny",
        }),
      ],
    });
    expect(body.decisions[1]).toMatchObject({ baselineAction: "allow", changed: true });
  });

  it("caps `to` at `asOf` and returns an empty result for an empty range", async () => {
    const response = await buildApp().inject({
      method: "POST",
      url: SIMULATE_PATH,
      payload: {
        policyVersionId: "pv_baseline",
        from: "2025-01-01T00:00:00.000Z",
        to: "2025-01-02T00:00:00.000Z",
      },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as SimulationBody;
    expect(body.decisions).toEqual([]);
    expect(body.metrics.total).toBe(0);
    expect(body.dataset.rows).toBe(0);
  });

  it.each([
    [{}, "INVALID_PAYLOAD"],
    [{ policyVersionId: "pv_baseline", from: "not-a-date" }, "INVALID_DATE"],
    [
      { policyVersionId: "pv_baseline", from: "2025-03-01T00:00:00.000Z", to: "2025-02-01T00:00:00.000Z" },
      "INVALID_RANGE",
    ],
  ] as const)("returns 400 for %j", async (payload, code) => {
    const response = await buildApp().inject({ method: "POST", url: SIMULATE_PATH, payload });

    expect(response.statusCode).toBe(400);
    expect((response.json() as ErrorEnvelope).error.code).toBe(code);
  });

  it.each([
    [{ policyVersionId: "pv_missing" }, "POLICY_VERSION_NOT_FOUND"],
    [{ policyVersionId: "pv_baseline", baselineVersionId: "pv_missing" }, "BASELINE_VERSION_NOT_FOUND"],
  ] as const)("returns 404 for %j", async (payload, code) => {
    const response = await buildApp().inject({ method: "POST", url: SIMULATE_PATH, payload });

    expect(response.statusCode).toBe(404);
    const body = response.json() as ErrorEnvelope;
    expect(body.error.code).toBe(code);
    expect(body.error.message).toBe("Policy version not found");
  });

  it("returns 422 DATASET_NOT_SEEDED when the analytics dataset is empty", async () => {
    const app = buildApp({
      analytics: makeAnalytics({ loadError: new Error("DATASET_NOT_SEEDED") }),
    });

    const response = await app.inject({
      method: "POST",
      url: SIMULATE_PATH,
      payload: { policyVersionId: "pv_baseline" },
    });

    expect(response.statusCode).toBe(422);
    expect(response.json()).toEqual({
      error: { code: "DATASET_NOT_SEEDED", message: "Seed the dataset first" },
    } satisfies ErrorEnvelope);
  });

  it("returns 500 SIMULATION_FAILED for an unexpected failure", async () => {
    const app = buildApp({ analytics: makeAnalytics({ loadError: new Error("query failed") }) });

    const response = await app.inject({
      method: "POST",
      url: SIMULATE_PATH,
      payload: { policyVersionId: "pv_baseline" },
    });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: { code: "SIMULATION_FAILED", message: "query failed" },
    } satisfies ErrorEnvelope);
  });

  it.each([
    ["control", makePolicies({}, { configured: false }), "CONTROL_DATABASE_URL"],
  ] as const)("returns 503 when %s is unconfigured", async (_store, policies, envVar) => {
    const response = await buildApp({ policies }).inject({
      method: "POST",
      url: SIMULATE_PATH,
      payload: { policyVersionId: "pv_baseline" },
    });

    expect(response.statusCode).toBe(503);
    expect((response.json() as ErrorEnvelope).error.message).toContain(envVar);
  });

  it("returns 503 when the analytics store is unconfigured", async () => {
    const analytics = makeAnalytics();
    const response = await buildApp({
      analytics: { ...analytics, configured: false },
    }).inject({
      method: "POST",
      url: SIMULATE_PATH,
      payload: { policyVersionId: "pv_baseline" },
    });

    expect(response.statusCode).toBe(503);
    expect((response.json() as ErrorEnvelope).error.message).toContain("CLICKHOUSE_URL");
  });
});

describe("GET /api/evaluate", () => {
  it("returns the feature row, the decision, and the policy version", async () => {
    const response = await buildApp().inject({
      method: "GET",
      url: `${EVALUATE_PATH}?policyVersionId=pv_baseline&transactionId=txn_large`,
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      row: Record<string, unknown>;
      decision: Record<string, unknown>;
      policyVersion: Record<string, unknown>;
    };
    expect(body.row).toMatchObject({
      transactionId: "txn_large",
      // The stored-row read joins that transaction's replica observations.
      riskOutcome: "bad",
      riskType: "amount",
      outcomeSource: "chargeback",
      labelMaturedAt: "2025-06-02T12:00:00.000Z",
      riskScore: 64,
      riskScoreAsOf: "2025-03-04T12:00:00.000Z",
    });
    expect(body.decision).toMatchObject({ action: "deny" });
    expect(body.policyVersion).toEqual({ id: "pv_baseline", version: 1, status: "active" });
    expect("expectedAction" in body.row).toBe(false);
  });

  it("returns 400 INVALID_QUERY when a parameter is missing", async () => {
    const response = await buildApp().inject({
      method: "GET",
      url: `${EVALUATE_PATH}?policyVersionId=pv_baseline`,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      error: { code: "INVALID_QUERY", message: "policyVersionId and transactionId are required" },
    } satisfies ErrorEnvelope);
  });

  it.each([
    ["POLICY_VERSION_NOT_FOUND", `${EVALUATE_PATH}?policyVersionId=pv_missing&transactionId=txn_large`],
    ["TRANSACTION_NOT_FOUND", `${EVALUATE_PATH}?policyVersionId=pv_baseline&transactionId=txn_missing`],
  ] as const)("returns 404 %s", async (code, url) => {
    const response = await buildApp().inject({ method: "GET", url });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: { code, message: "Not found" } } satisfies ErrorEnvelope);
  });

  it("returns 500 EVALUATION_FAILED for an unexpected failure", async () => {
    const app = buildApp({ analytics: makeAnalytics({ findError: new Error("boom") }) });

    const response = await app.inject({
      method: "GET",
      url: `${EVALUATE_PATH}?policyVersionId=pv_baseline&transactionId=txn_large`,
    });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: { code: "EVALUATION_FAILED", message: "boom" },
    } satisfies ErrorEnvelope);
  });
});

/** An analytics reader that fails the route if the hypothetical path reads it. */
function makeUntouchableAnalytics(): AnalyticsReader {
  const forbidden = (): never => {
    throw new Error("the hypothetical evaluation must not read the analytics store");
  };
  return {
    configured: true,
    envVar: "CLICKHOUSE_URL",
    async getFeatureMeta() {
      return forbidden();
    },
    async findFeatureMeta() {
      return forbidden();
    },
    async loadFeatureRows() {
      return forbidden();
    },
    async findFeatureRow() {
      return forbidden();
    },
    async loadOutcomeRows() {
      return forbidden();
    },
    async findOutcomeRows() {
      return forbidden();
    },
    async close() {},
  };
}

/** Saturday 2025-03-01, 23:30 UTC: after hours and on a weekend. */
const HYPOTHETICAL_OCCURRED_AT = new Date("2025-03-01T23:30:00.000Z");

/** A complete wire context: every `PolicyContext` input, ISO occurrence time. */
const HYPOTHETICAL_CONTEXT = {
  transactionId: "hyp_1",
  occurredAt: HYPOTHETICAL_OCCURRED_AT.toISOString(),
  employeeId: "emp_1",
  employeeName: "Hypothetical Employee",
  departmentId: "dep_1",
  departmentName: "Hypothetical Department",
  seniority: "senior",
  employeeCountry: "US",
  merchantId: "mer_1",
  merchantName: "Hypothetical Merchant",
  merchantCategory: "software",
  merchantCountry: "US",
  approvedVendor: false,
  amountCents: 48_000,
  currency: "USD",
  ...timeFeatures(HYPOTHETICAL_OCCURRED_AT),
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
} as const;

describe("POST /api/evaluate", () => {
  it("returns the full decision for a complete context and writes nothing", async () => {
    const policies = makePolicies();

    const response = await buildApp({
      policies,
      analytics: makeUntouchableAnalytics(),
    }).inject({
      method: "POST",
      url: EVALUATE_PATH,
      payload: { policyVersionId: "pv_baseline", context: HYPOTHETICAL_CONTEXT },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as HypotheticalEvaluationResponse & Record<string, unknown>;
    expect(body.policyVersion).toEqual({ id: "pv_baseline", version: 1, status: "active" });
    expect(body.decision).toMatchObject({
      action: "review",
      reviewTier: "manager",
      reason: "Per-transaction cap near cap: $480 of $500",
    });
    expect(body.decision.evaluations).toHaveLength(12);
    expect(body.decision.matched.map((hit) => hit.id)).toEqual([
      "limit.per_transaction",
      "rule.after_hours",
      "rule.weekend",
    ]);
    // The hypothetical response carries no row: there is nothing to persist or
    // echo, and the analytics store was never called (its reader throws).
    expect("row" in body).toBe(false);
  });

  it("does not require the analytics store to be configured", async () => {
    const analytics = makeUntouchableAnalytics();
    const response = await buildApp({
      analytics: { ...analytics, configured: false },
    }).inject({
      method: "POST",
      url: EVALUATE_PATH,
      payload: { policyVersionId: "pv_baseline", context: HYPOTHETICAL_CONTEXT },
    });

    expect(response.statusCode).toBe(200);
  });

  it.each([
    { payload: {}, why: "an empty body" },
    { payload: { policyVersionId: "pv_baseline" }, why: "no context" },
    {
      payload: {
        policyVersionId: "pv_baseline",
        context: { ...HYPOTHETICAL_CONTEXT, employeeName: "" },
      },
      why: "an empty attribute",
    },
    {
      payload: {
        policyVersionId: "pv_baseline",
        context: { ...HYPOTHETICAL_CONTEXT, hourOfDay: 24 },
      },
      why: "an impossible hour",
    },
    {
      payload: {
        policyVersionId: "pv_baseline",
        context: { ...HYPOTHETICAL_CONTEXT, occurredAt: "2025-03-01" },
      },
      why: "a non-ISO occurrence time",
    },
    {
      payload: { policyVersionId: "pv_baseline", context: { ...HYPOTHETICAL_CONTEXT, riskScore: 91 } },
      why: "a nested risk score",
    },
    {
      payload: { policyVersionId: "pv_baseline", context: HYPOTHETICAL_CONTEXT, riskOutcome: "bad" },
      why: "a top-level label",
    },
  ])("returns 400 INVALID_PAYLOAD for $why", async ({ payload }) => {
    const response = await buildApp().inject({
      method: "POST",
      url: EVALUATE_PATH,
      payload,
    });

    expect(response.statusCode).toBe(400);
    const body = response.json() as ErrorEnvelope;
    expect(body.error.code).toBe("INVALID_PAYLOAD");
    expect(body.error.message).toBe("Request validation failed");
    expect(Array.isArray(body.error.details)).toBe(true);
  });

  it("returns 404 POLICY_VERSION_NOT_FOUND for an unknown policy version", async () => {
    const response = await buildApp().inject({
      method: "POST",
      url: EVALUATE_PATH,
      payload: { policyVersionId: "pv_missing", context: HYPOTHETICAL_CONTEXT },
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: {
        code: "POLICY_VERSION_NOT_FOUND",
        message: "Policy version not found",
      },
    } satisfies ErrorEnvelope);
  });

  it("returns 500 EVALUATION_FAILED for an unexpected failure", async () => {
    const policies = {
      configured: true,
      async getVersion(): Promise<PolicyVersionRow | null> {
        throw new Error("control read failed");
      },
    };

    const response = await buildApp({ policies }).inject({
      method: "POST",
      url: EVALUATE_PATH,
      payload: { policyVersionId: "pv_baseline", context: HYPOTHETICAL_CONTEXT },
    });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: { code: "EVALUATION_FAILED", message: "control read failed" },
    } satisfies ErrorEnvelope);
  });

  it("returns 503 when the control store is unconfigured", async () => {
    const response = await buildApp({
      policies: makePolicies({ pv_baseline: BASELINE }, { configured: false }),
    }).inject({
      method: "POST",
      url: EVALUATE_PATH,
      payload: { policyVersionId: "pv_baseline", context: HYPOTHETICAL_CONTEXT },
    });

    expect(response.statusCode).toBe(503);
    expect((response.json() as ErrorEnvelope).error.message).toContain("CONTROL_DATABASE_URL");
  });
});

/**
 * Enough rows for the optimizer: 100+ total, a train split before 2025-07-01, a
 * validation split after it, and matured labels on both sides.
 */
function optimizerRows(count = 240): FeatureRow[] {
  const trainEnd = Date.parse("2025-07-01T00:00:00.000Z");
  return Array.from({ length: count }, (_, index) => {
    const occurredAt = new Date(
      index < count / 2
        ? Date.parse("2025-02-01T12:00:00.000Z") + index * 3_600_000
        : trainEnd + (index - count / 2) * 3_600_000,
    );
    return makeFeatureRow({
      transactionId: `txn_${String(index).padStart(3, "0")}`,
      occurredAt,
      amountCents: 1_000 + (index % 7) * 250,
    });
  });
}

/**
 * The replica that gives `optimizerRows()` the pre-split label distribution:
 * every fifth row carries a chargeback observed at its maturity (bad), every
 * other row has no observation (matured, assumed clean).
 */
function optimizerOutcomes(rows: readonly FeatureRow[]): OutcomeRow[] {
  return rows
    .filter((_, index) => index % 5 === 0)
    .map((row) => ({
      outcomeId: `oe_${row.transactionId}`,
      transactionId: row.transactionId,
      source: "chargeback" as const,
      outcome: "bad" as const,
      riskType: "velocity",
      observedAt: new Date(row.occurredAt.getTime() + 90 * 86_400_000),
      amountCents: row.amountCents,
    }));
}

/** A fake over the optimizer rows plus their replica. */
function optimizerAnalytics(rows: FeatureRow[] = optimizerRows()): AnalyticsReader {
  return makeAnalytics({ rows, outcomes: optimizerOutcomes(rows) });
}

describe("POST /api/optimize", () => {
  it("returns the optimizer contract plus the pipeline state", async () => {
    const rows = optimizerRows();
    const stats = makeStats({ ...STATS, featureRows: rows.length });
    const ledger = makeLedger({
      ...LEDGER_UP,
      totals: { ...LEDGER_UP.totals, transactions: rows.length + 2 },
    });
    const response = await buildApp({
      analytics: optimizerAnalytics(rows),
      stats,
      ledger,
    }).inject({ method: "POST", url: OPTIMIZE_PATH, payload: { baselineVersionId: "pv_baseline" } });

    expect(response.statusCode).toBe(200);
    const body = response.json() as OptimizationBody;
    expect(body.baseline.config).toEqual(defaultPolicyConfig);
    expect(body.candidate.hash).toEqual(expect.any(String));
    expect(body.score.baseline).toBe(100);
    expect(body.budget.maxEvaluations).toBe(300);
    expect(body.budget.maxWallClockMs).toBe(20_000);
    expect(body.algorithmVersion).toBe("coordinate-hill-climb@2");
    // The documented defaults: manual approvals, the rate measure, and the caps.
    expect(body).toMatchObject({
      target: "review_rate",
      badApprovalMeasure: "rate",
      targetReviewReduction: 0.3,
      minReviewReduction: 0.2,
      minObjectiveReduction: 0.1,
      maxReviewRateRelative: 0.05,
      maxBadApprovalRelative: 0.05,
      maxFalseRejectionDelta: 0.01,
      maxDenyRateDelta: 0.01,
      seed: 1337,
    });
    expect(body.targetMetrics.train.baseline).toBe(body.baseline.train.reviewRate);
    expect(body.targetMetrics.train.candidate).toBe(body.candidate.train.reviewRate);
    expect(body.targetMetrics.all.baseline).toBe(body.baseline.all.reviewRate);
    expect(body.feasibility.minTargetReduction).toBe(0.2);
    expect(body.selectedKnobIds).toEqual([
      "rules.afterHours",
      "rules.weekend",
      "rules.newMerchant",
    ]);
    // Every row is matured at the label date; the bad fifth comes from the replica.
    expect(body.dataset).toMatchObject({
      rows: rows.length,
      labeledRows: rows.length,
      unknownRows: 0,
      coverage: 1,
      labelAsOf: "2026-02-28T23:59:59.999Z",
    });
    expect(body.baseline.all.badApprovals).toBeGreaterThan(0);
    expect(body.dataset.ingest).toEqual(STATS.ingest);
    expect(body.dataset.lag).toBe(2);
    // The outcome replica is caught up: the labels came from it, not from a lag.
    expect(body.dataset.outcomeIngest).toEqual(STATS.outcomeIngest);
    expect(body.dataset.outcomeLag).toBe(0);
    expect(Array.isArray(body.policyDiffs)).toBe(true);
    expect(Array.isArray(body.history)).toBe(true);
  });

  it("reuses the recorded defaults and echoes overrides", async () => {
    const rows = optimizerRows();
    const response = await buildApp({
      analytics: optimizerAnalytics(rows),
    }).inject({
      method: "POST",
      url: OPTIMIZE_PATH,
      payload: {
        baselineVersionId: "pv_baseline",
        targetReviewReduction: 0.4,
        minReviewReduction: 0.1,
        maxBadApprovalRelative: 0.1,
        maxFalseRejectionDelta: 0.02,
        maxDenyRateDelta: 0.02,
        seed: 42,
        maxEvaluations: 50,
        maxWallClockMs: 5_000,
      },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as OptimizationBody;
    expect(body).toMatchObject({
      targetReviewReduction: 0.4,
      minReviewReduction: 0.1,
      maxBadApprovalRelative: 0.1,
      maxFalseRejectionDelta: 0.02,
      maxDenyRateDelta: 0.02,
      seed: 42,
    });
    expect(body.budget).toMatchObject({ maxEvaluations: 50, maxWallClockMs: 5_000 });
  });

  it("accepts a non-review target, the amount measure, and the caps", async () => {
    const rows = optimizerRows();
    const response = await buildApp({
      analytics: optimizerAnalytics(rows),
    }).inject({
      method: "POST",
      url: OPTIMIZE_PATH,
      payload: {
        baselineVersionId: "pv_baseline",
        target: "bad_approvals",
        badApprovalMeasure: "amount",
        minObjectiveReduction: 0.05,
        maxReviewRateRelative: 0.02,
        maxBadApprovalRelative: 0.03,
      },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as OptimizationBody;
    expect(body).toMatchObject({
      target: "bad_approvals",
      badApprovalMeasure: "amount",
      minObjectiveReduction: 0.05,
      maxReviewRateRelative: 0.02,
      maxBadApprovalRelative: 0.03,
      minReviewReduction: 0.2,
    });
    expect(body.feasibility.minTargetReduction).toBe(0.05);
    expect(body.targetMetrics.train.baseline).toBe(body.baseline.train.badApprovalAmountCents);
    expect(body.targetMetrics.train.candidate).toBe(body.candidate.train.badApprovalAmountCents);
  });

  it("returns 400 INVALID_PAYLOAD for an unknown target or measure", async () => {
    const unknownTarget = await buildApp().inject({
      method: "POST",
      url: OPTIMIZE_PATH,
      payload: { baselineVersionId: "pv_baseline", target: "risk_catch" },
    });
    expect(unknownTarget.statusCode).toBe(400);
    expect((unknownTarget.json() as ErrorEnvelope).error.code).toBe("INVALID_PAYLOAD");

    const unknownMeasure = await buildApp().inject({
      method: "POST",
      url: OPTIMIZE_PATH,
      payload: { baselineVersionId: "pv_baseline", badApprovalMeasure: "count" },
    });
    expect(unknownMeasure.statusCode).toBe(400);
    expect((unknownMeasure.json() as ErrorEnvelope).error.code).toBe("INVALID_PAYLOAD");
  });

  it("returns 400 INVALID_PAYLOAD for an out-of-range budget", async () => {
    const response = await buildApp().inject({
      method: "POST",
      url: OPTIMIZE_PATH,
      payload: { baselineVersionId: "pv_baseline", maxEvaluations: 601 },
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as ErrorEnvelope).error.code).toBe("INVALID_PAYLOAD");
  });

  it("returns 404 POLICY_VERSION_NOT_FOUND for an unknown baseline", async () => {
    const response = await buildApp().inject({
      method: "POST",
      url: OPTIMIZE_PATH,
      payload: { baselineVersionId: "pv_missing" },
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: { code: "POLICY_VERSION_NOT_FOUND", message: "Baseline policy version not found" },
    } satisfies ErrorEnvelope);
  });

  it("returns 422 DATASET_NOT_SEEDED when the dataset is absent", async () => {
    const app = buildApp({ analytics: makeAnalytics({ loadError: new Error("DATASET_NOT_SEEDED") }) });

    const response = await app.inject({
      method: "POST",
      url: OPTIMIZE_PATH,
      payload: { baselineVersionId: "pv_baseline" },
    });

    expect(response.statusCode).toBe(422);
    expect(response.json()).toEqual({
      error: { code: "DATASET_NOT_SEEDED", message: "The seeded dataset is not ready" },
    } satisfies ErrorEnvelope);
  });

  it("returns 422 INSUFFICIENT_LABELED_DATA when every row is immature at the label date", async () => {
    const rows = optimizerRows();
    const response = await buildApp({
      analytics: optimizerAnalytics(rows),
    }).inject({
      method: "POST",
      url: OPTIMIZE_PATH,
      payload: { baselineVersionId: "pv_baseline", labelAsOf: "2025-01-15T00:00:00.000Z" },
    });

    expect(response.statusCode).toBe(422);
    expect((response.json() as ErrorEnvelope).error.code).toBe("INSUFFICIENT_LABELED_DATA");
  });

  it("returns 400 NO_KNOBS_SELECTED when no valid knob is selected", async () => {
    const rows = optimizerRows();
    const response = await buildApp({
      analytics: optimizerAnalytics(rows),
    }).inject({
      method: "POST",
      url: OPTIMIZE_PATH,
      payload: { baselineVersionId: "pv_baseline", knobIds: ["rules.unknown"] },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      error: { code: "NO_KNOBS_SELECTED", message: "Select at least one valid knob" },
    } satisfies ErrorEnvelope);
  });

  it("returns 500 OPTIMIZATION_FAILED for an unexpected failure", async () => {
    const app = buildApp({ analytics: makeAnalytics({ loadError: new Error("boom") }) });

    const response = await app.inject({
      method: "POST",
      url: OPTIMIZE_PATH,
      payload: { baselineVersionId: "pv_baseline" },
    });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: { code: "OPTIMIZATION_FAILED", message: "boom" },
    } satisfies ErrorEnvelope);
  });

  it("returns 503 when a store is unconfigured", async () => {
    const analytics = makeAnalytics();
    const response = await buildApp({ analytics: { ...analytics, configured: false } }).inject({
      method: "POST",
      url: OPTIMIZE_PATH,
      payload: { baselineVersionId: "pv_baseline" },
    });

    expect(response.statusCode).toBe(503);
    expect((response.json() as ErrorEnvelope).error.code).toBe("STORE_UNAVAILABLE");
  });
});
