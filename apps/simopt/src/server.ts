/**
 * Simulator/optimizer service entry point.
 *
 * Simopt owns `db-control` and `db-analytics` and connects to `db-queue` for
 * queue operations only:
 *
 * - the ingestion consumer (`src/ingest/`) reads `TransactionCreated` v1 events
 *   from `db-queue` in ordered micro-batches and upserts `PolicyFeatureRow` rows
 *   plus the `IngestState` watermark in `db-analytics`;
 * - `GET /health` probes all three stores and reports the dataset metadata, the
 *   ingest watermark, and lag against the ledger (`src/health/routes.ts`);
 * - `GET /api/data/summary` is the data screen's read model
 *   (`src/data/routes.ts`).
 *
 * The ledger is a peer service, not a store: simopt reads its transaction totals
 * over HTTP at `LEDGER_URL` to compute lag, and a missing or unreachable ledger
 * reports the ledger as unknown with `lag: null` instead of failing health.
 *
 * `POST /admin/drain`, `POST /admin/reset`, the policy API, simulation,
 * evaluation, and optimization land later in task group 4.
 *
 * Every store URL is optional at boot: a missing URL makes health report that
 * store down and disables the consumer, instead of failing the process.
 */

import { pathToFileURL } from "node:url";
import Fastify, { type FastifyInstance } from "fastify";
import { createAnalyticsStatsStore } from "./analytics/stats.js";
import { loadConfig, type SimoptConfig } from "./config.js";
import { registerDataRoutes } from "./data/routes.js";
import { registerHealthRoutes } from "./health/routes.js";
import { createIngestionConsumer, type IngestionConsumer } from "./ingest/consumer.js";
import { createPrismaFeatureStore } from "./ingest/store.js";
import { createLedgerClient } from "./ledger/client.js";
import { createPostgresStore, type Store } from "./stores.js";

export const SERVICE_NAME = "simopt";
export const SERVICE_VERSION = "0.1.0";

export type { DataSummaryBody } from "./data/routes.js";
export type { HealthBody } from "./health/routes.js";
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

  // The queue probe is a plain connectivity check; the consumer below is what
  // actually works jobs.
  const stores: Store[] = [
    createPostgresStore("control", "CONTROL_DATABASE_URL", config.controlDatabaseUrl),
    createPostgresStore("analytics", "ANALYTICS_DATABASE_URL", config.analyticsDatabaseUrl),
    createPostgresStore("queue", "QUEUE_DATABASE_URL", config.queueDatabaseUrl),
  ];

  // The analytics writer and the health/summary reads are separate clients: a
  // batch upsert must not starve (or be starved by) a read of the pipeline state.
  const featureStore = createPrismaFeatureStore({
    analyticsDatabaseUrl: config.analyticsDatabaseUrl,
    logger: app.log,
  });
  const statsStore = createAnalyticsStatsStore({
    analyticsDatabaseUrl: config.analyticsDatabaseUrl,
  });
  // The ledger client is lazy: nothing is contacted until health or the summary
  // is requested, and an unset URL reports the ledger as unknown.
  const ledgerClient = createLedgerClient({ ledgerUrl: config.ledgerUrl });

  const ingestion = createIngestionConsumer({
    queueDatabaseUrl: config.queueDatabaseUrl,
    store: featureStore,
    logger: app.log,
  });

  app.addHook("onClose", async () => {
    // Stop consuming before closing the clients the batches write through.
    await ingestion.stop();
    await Promise.all([
      ...stores.map((store) => store.close()),
      featureStore.close(),
      statsStore.close(),
    ]);
  });

  registerHealthRoutes(app, {
    service: SERVICE_NAME,
    version: SERVICE_VERSION,
    stores,
    stats: statsStore,
    ledger: ledgerClient,
  });

  registerDataRoutes(app, { stats: statsStore, ledger: ledgerClient });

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
