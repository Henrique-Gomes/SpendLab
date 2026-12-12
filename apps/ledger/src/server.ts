/**
 * Ledger service entry point.
 *
 * The service owns `db-ledger` and publishes to `db-queue`:
 *
 * - `POST /transactions` validates and persists batches atomically, then
 *   publishes one `TransactionCreated` v1 event per committed row;
 * - `POST /transactions/:id/outcomes` appends one outcome observation for an
 *   existing transaction and publishes one `OutcomeObserved` v1 event;
 * - `GET /master-data` is the read-only master-data listing the data screen's
 *   transaction builder selects from (`manual-transaction`);
 * - `GET /health` probes `db-ledger` and `db-queue` and reports the seeded
 *   totals (counts plus the `LedgerMeta` seed identity);
 * - `POST /admin/reset` truncates the ledger, purges the queue, reseeds through
 *   the deterministic loader, and republishes the event stream;
 * - `npm run db:seed:ledger` (`src/seed/main.ts`) loads the same dataset from the
 *   command line.
 *
 * Both stores are optional at boot: a missing URL makes health report that store
 * down and intake answer 503 instead of failing the process.
 */

import { pathToFileURL } from "node:url";
import Fastify, { type FastifyInstance } from "fastify";
import { createPgBossQueuePurger } from "./admin/queue.js";
import { createResetService } from "./admin/reset.js";
import { registerAdminRoutes } from "./admin/routes.js";
import {
  LEDGER_DATABASE_URL_VAR,
  QUEUE_DATABASE_URL_VAR,
  loadConfig,
  type LedgerConfig,
} from "./config.js";
import { createPgBossPublisher } from "./events/publisher.js";
import { LEDGER_STORE_NAME, QUEUE_STORE_NAME, registerHealthRoutes } from "./health/routes.js";
import { createLedgerStore } from "./ledger-store.js";
import { registerMasterDataRoutes } from "./master-data/routes.js";
import { createPrismaMasterDataStore } from "./master-data/store.js";
import { createPrismaOutcomeWriter } from "./outcomes/prisma-writer.js";
import { registerOutcomeRoutes } from "./outcomes/routes.js";
import { createOutcomeService } from "./outcomes/service.js";
import { createPrismaLedgerMetaStore } from "./seed/ledger-meta.js";
import { seedLedger } from "./seed/seed.js";
import { createPostgresStore, type Store } from "./stores.js";
import { MAX_BATCH_BODY_BYTES } from "./transactions/contract.js";
import { createPrismaTransactionWriter } from "./transactions/prisma-writer.js";
import { registerTransactionRoutes } from "./transactions/routes.js";
import { createIngestService } from "./transactions/service.js";

export type { HealthBody } from "./health/routes.js";

export const SERVICE_NAME = "ledger";
export const SERVICE_VERSION = "0.1.0";

/** Optional build overrides; tests silence the request log. */
export interface BuildServerOptions {
  logger?: boolean;
}

export function buildServer(
  config: LedgerConfig = loadConfig(),
  options: BuildServerOptions = {},
): FastifyInstance {
  const app = Fastify({ logger: options.logger ?? true, bodyLimit: MAX_BATCH_BODY_BYTES });

  // Health probes both stores on every request. A store without a URL is not a
  // boot failure: the probe reports it down, which is what a container without
  // its database should look like.
  const stores: Store[] = [
    createPostgresStore(LEDGER_STORE_NAME, LEDGER_DATABASE_URL_VAR, config.ledgerDatabaseUrl),
    createPostgresStore(QUEUE_STORE_NAME, QUEUE_DATABASE_URL_VAR, config.queueDatabaseUrl),
  ];

  // Maintenance access (health totals, reset truncate) and the intake writer are
  // separate clients: neither path can starve the other. The master-data reader
  // is a third, read-only one for the transaction builder.
  const ledgerStore = createLedgerStore(config.ledgerDatabaseUrl);
  const transactionWriter = createPrismaTransactionWriter(config.ledgerDatabaseUrl);
  const outcomeWriter = createPrismaOutcomeWriter(config.ledgerDatabaseUrl);
  const masterData = createPrismaMasterDataStore(config.ledgerDatabaseUrl);

  // The publisher is created eagerly but connects lazily on the first publish, so
  // an unreachable db-queue costs a log line, not a failed request.
  const publisher = createPgBossPublisher({
    queueDatabaseUrl: config.queueDatabaseUrl,
    logger: app.log,
  });

  // Intake and reset share one ingest service: a reset row goes through exactly
  // the validator, atomic writer, and publisher an HTTP batch does. Outcomes
  // share the feedback service the outcome endpoint uses, so a reset observation
  // goes through exactly the writer and publisher `POST /transactions/:id/outcomes`
  // uses.
  const ingest = createIngestService(transactionWriter, publisher, app.log);
  const outcomes = createOutcomeService(outcomeWriter, publisher, { logger: app.log });
  const ledgerMeta = createPrismaLedgerMetaStore(config.ledgerDatabaseUrl);
  const queuePurger = createPgBossQueuePurger({
    queueDatabaseUrl: config.queueDatabaseUrl,
    logger: app.log,
  });

  app.addHook("onClose", async () => {
    await Promise.all([
      ...stores.map((store) => store.close()),
      ledgerStore.close(),
      transactionWriter.close(),
      outcomeWriter.close(),
      masterData.close(),
      publisher.close(),
      ledgerMeta.close(),
      queuePurger.close(),
    ]);
  });

  registerHealthRoutes(app, {
    service: SERVICE_NAME,
    version: SERVICE_VERSION,
    stores,
    ledger: ledgerStore,
  });

  registerAdminRoutes(app, {
    reset: createResetService({
      ledger: ledgerStore,
      queue: queuePurger,
      seed: () => seedLedger({ ingest, outcomes, meta: ledgerMeta, logger: app.log }),
      logger: app.log,
    }),
  });

  registerTransactionRoutes(app, { ingest });
  registerOutcomeRoutes(app, { outcomes });
  registerMasterDataRoutes(app, { store: masterData });

  return app;
}

async function start(config: LedgerConfig = loadConfig()): Promise<void> {
  const app = buildServer(config);

  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    app.log.info({ signal }, "shutting down");
    try {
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
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  void start();
}
