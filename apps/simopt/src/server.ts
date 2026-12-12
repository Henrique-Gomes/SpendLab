/**
 * Simulator/optimizer service entry point.
 *
 * Simopt owns `db-control` and the ClickHouse analytics store and connects to
 * `db-queue` for queue operations only:
 *
 * - the ingestion consumer (`src/ingest/`) reads `TransactionCreated` and
 *   `OutcomeObserved` v1 events from `db-queue` in ordered micro-batches and
 *   appends `PolicyFeatureRow` rows plus the transaction watermark
 *   (`src/ingest/clickhouse-store.ts`) and `transaction_outcomes` replica rows
 *   plus the independent outcome watermark (`src/ingest/outcome-store.ts`) to
 *   ClickHouse;
 * - `GET /health` probes all three stores and reports the dataset metadata
 *   derived from ClickHouse, the ingest watermark, and lag against the ledger
 *   (`src/health/routes.ts`);
 * - `GET /api/data/summary` is the data screen's read model
 *   (`src/data/routes.ts`);
 * - the policy API (`src/policies/`), synchronous `POST /api/simulate`,
 *   `GET`/`POST /api/evaluate`, and `POST /api/optimize` (`src/sim/`) read
 *   policies from `db-control` and feature rows from ClickHouse with `FINAL`
 *   (`src/sim/clickhouse-analytics.ts`). The `POST` evaluation is the
 *   hypothetical path: it reads one policy version and writes nothing;
 * - `POST /admin/drain` processes everything queued synchronously
 *   (`src/admin/drain.ts`), and `POST /admin/reset` plus `POST /api/data/reset`
 *   run the two-service reset (`src/admin/reset.ts`), which truncates the
 *   ClickHouse tables.
 *
 * The analytics store is ClickHouse; there is no Postgres analytics read path.
 *
 * The ledger is a peer service, not a store: simopt reads its transaction totals
 * over HTTP at `LEDGER_URL` to compute lag, calls its `POST /admin/reset` during
 * a reset, and a missing or unreachable ledger reports the ledger as unknown with
 * `lag: null` instead of failing health.
 *
 * Every store URL is optional at boot: a missing URL makes health report that
 * store down and the routes that need it answer `503 STORE_UNAVAILABLE`, instead
 * of failing the process.
 */

import { pathToFileURL } from "node:url";
import Fastify, { type FastifyInstance } from "fastify";
import { createClickHouseAnalyticsResetter } from "./admin/analytics.js";
import { createControlResetter } from "./admin/control.js";
import { createDrainService } from "./admin/drain.js";
import { createQueuePurger } from "./admin/queue.js";
import { createResetService } from "./admin/reset.js";
import { registerAdminRoutes } from "./admin/routes.js";
import { createClickHouseAnalyticsStatsStore } from "./analytics/stats.js";
import { createClickHouseStore } from "./clickhouse/client.js";
import { loadClickHouseSettings } from "./clickhouse/settings.js";
import { loadConfig, type SimoptConfig } from "./config.js";
import { registerDataRoutes } from "./data/routes.js";
import { registerErrorEnvelope } from "./http/errors.js";
import { registerHealthRoutes } from "./health/routes.js";
import { createIngestionConsumer, type IngestionConsumer } from "./ingest/consumer.js";
import { createClickHouseFeatureStore } from "./ingest/clickhouse-store.js";
import { createClickHouseOutcomeStore } from "./ingest/outcome-store.js";
import { createLedgerClient } from "./ledger/client.js";
import { registerPolicyRoutes } from "./policies/routes.js";
import { createPolicyService } from "./policies/service.js";
import { createPrismaControlStore } from "./policies/store.js";
import { createClickHouseAnalyticsReader } from "./sim/clickhouse-analytics.js";
import { registerSimRoutes } from "./sim/routes.js";
import { createPostgresStore, type Store } from "./stores.js";

export const SERVICE_NAME = "simopt";
export const SERVICE_VERSION = "0.1.0";

export type { DrainSummary } from "./admin/drain.js";
export type { ResetSummary } from "./admin/reset.js";
export type { DataSummaryBody } from "./data/routes.js";
export type { ErrorEnvelope } from "./http/errors.js";
export type { HealthBody } from "./health/routes.js";
export type { PolicyCompareBody, PolicyListBody, PolicyVersionBody } from "./policies/routes.js";
export type { ActivePolicySummary } from "./policies/types.js";
export type { EvaluationResponse } from "./sim/simulate.js";
export type { OptimizationBody, SimulationBody } from "./sim/routes.js";
export type { StoreStatus } from "./stores.js";

/** Optional build overrides; tests silence the request log. */
export interface BuildServiceOptions {
  logger?: boolean;
}

/** The built service: the HTTP app plus the ingestion lifecycle to drive. */
export interface SimoptService {
  app: FastifyInstance;
  /** Consumer lifecycle: `start()` after listen, `stop()` on shutdown. */
  ingestion: IngestionConsumer;
}

/**
 * Build the service without listening.
 *
 * The consumer is created eagerly but connects lazily, so building the app never
 * touches `db-queue`; `start()` is what launches the poll loop, and closing the
 * app stops it.
 */
export function buildService(
  config: SimoptConfig = loadConfig(),
  options: BuildServiceOptions = {},
): SimoptService {
  const app = Fastify({ logger: options.logger ?? true });
  // Framework-level request errors (malformed JSON, oversized body, …) use the
  // same `{ error: { code, message, details? } }` envelope as every route.
  registerErrorEnvelope(app);

  const clickhouseSettings = config.clickhouse ?? loadClickHouseSettings({});

  // The analytics store's probe. The store is ClickHouse, so the probe is the
  // ClickHouse connectivity check; it is registered under the `analytics` key
  // health has always reported, and its detail is also exposed as `clickhouse`.
  const clickhouse = createClickHouseStore(clickhouseSettings, {
    application: "spendlab-simopt",
  });
  const analyticsProbe: Store = {
    name: "analytics",
    envVar: clickhouse.envVar,
    async check() {
      const status = await clickhouse.check();
      return { ...status, name: "analytics" };
    },
    close: () => clickhouse.close(),
  };

  // The control store and the queue are unchanged; only the analytics store moved.
  const stores: Store[] = [
    createPostgresStore("control", "CONTROL_DATABASE_URL", config.controlDatabaseUrl),
    analyticsProbe,
    createPostgresStore("queue", "QUEUE_DATABASE_URL", config.queueDatabaseUrl),
  ];

  if (clickhouse.configured) {
    app.log.info(
      { database: clickhouseSettings.database, url: clickhouseSettings.url },
      "clickhouse configured as the analytics store; every feature read uses FINAL",
    );
  }

  // The analytics writer and the health/summary reads are separate clients: a
  // batch insert must not starve (or be starved by) a read of the pipeline state.
  const featureStore = createClickHouseFeatureStore({
    settings: clickhouseSettings,
    logger: app.log,
  });
  // The outcome replica has its own writer and its own watermark: a stalled
  // outcome event must not move (or hide behind) the transaction watermark.
  const outcomeStore = createClickHouseOutcomeStore({
    settings: clickhouseSettings,
    logger: app.log,
  });
  const statsStore = createClickHouseAnalyticsStatsStore({ settings: clickhouseSettings });
  // The ledger client is lazy: nothing is contacted until health or the summary
  // is requested, and an unset URL reports the ledger as unknown.
  const ledgerClient = createLedgerClient({ ledgerUrl: config.ledgerUrl });

  // The policy API's two stores: `db-control` for versions, ClickHouse for the
  // metrics computed when a version is saved.
  const controlStore = createPrismaControlStore({
    controlDatabaseUrl: config.controlDatabaseUrl,
    logger: app.log,
  });
  const analyticsReader = createClickHouseAnalyticsReader({
    settings: clickhouseSettings,
    logger: app.log,
  });
  const policies = createPolicyService({ control: controlStore, analytics: analyticsReader });

  const ingestion = createIngestionConsumer({
    queueDatabaseUrl: config.queueDatabaseUrl,
    store: featureStore,
    outcomeStore,
    logger: app.log,
  });

  // Admin maintenance clients. They are separate from the consumer and from the
  // health/summary readers: a reset truncates stores and purges the queue, and it
  // must not share a connection (or a failure) with the steady-state paths.
  const queuePurger = createQueuePurger({
    queueDatabaseUrl: config.queueDatabaseUrl,
    logger: app.log,
  });
  const analyticsResetter = createClickHouseAnalyticsResetter({
    settings: clickhouseSettings,
  });
  const controlResetter = createControlResetter({
    controlDatabaseUrl: config.controlDatabaseUrl,
  });

  const drain = createDrainService({
    ingestion,
    stats: statsStore,
    ledger: ledgerClient,
    logger: app.log,
  });

  app.addHook("onClose", async () => {
    // Stop consuming before closing the clients the batches write through.
    await ingestion.stop();
    await Promise.all([
      ...stores.map((store) => store.close()),
      featureStore.close(),
      outcomeStore.close(),
      statsStore.close(),
      controlStore.close(),
      analyticsReader.close(),
      queuePurger.close(),
      analyticsResetter.close(),
      controlResetter.close(),
    ]);
  });

  registerHealthRoutes(app, {
    service: SERVICE_NAME,
    version: SERVICE_VERSION,
    stores,
    stats: statsStore,
    ledger: ledgerClient,
  });

  registerDataRoutes(app, { stats: statsStore, ledger: ledgerClient, policies });

  registerPolicyRoutes(app, { policies });

  registerSimRoutes(app, {
    policies,
    analytics: analyticsReader,
    stats: statsStore,
    ledger: ledgerClient,
  });

  registerAdminRoutes(app, {
    drain,
    reset: createResetService({
      ingestion,
      queue: queuePurger,
      analytics: analyticsResetter,
      control: controlResetter,
      ledger: ledgerClient,
      drain,
      logger: app.log,
    }),
  });

  return { app, ingestion };
}

/** The app alone; used by callers that do not drive the consumer. */
export function buildServer(
  config: SimoptConfig = loadConfig(),
  options: BuildServiceOptions = {},
): FastifyInstance {
  return buildService(config, options).app;
}

async function start(config: SimoptConfig = loadConfig()): Promise<void> {
  const { app, ingestion } = buildService(config);

  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    app.log.info({ signal }, "shutting down");
    try {
      // `app.close()` runs the onClose hook, which stops the consumer first.
      await app.close();
      process.exit(0);
    } catch (error) {
      app.log.error(error, "shutdown failed");
      process.exit(1);
    }
  };

  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));

  try {
    await app.listen({ host: config.host, port: config.port });
  } catch (error) {
    app.log.error(error, "failed to start");
    process.exit(1);
  }

  // A missing or unreachable queue/store is not a boot failure: health reports
  // the store down and the HTTP server keeps serving.
  const result = await ingestion.start();
  if (!result.started) {
    if (result.reason === "failed") {
      app.log.error({ detail: result.detail }, "ingestion consumer failed to start");
    } else {
      app.log.info({ detail: result.detail }, "ingestion consumer disabled");
    }
  }
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  void start();
}
