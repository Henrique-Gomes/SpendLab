/**
 * Ledger service entry point.
 *
 * Phase 3.3 scope: `GET /health` probes db-ledger and `POST /transactions`
 * validates and persists batches atomically, then publishes one
 * `TransactionCreated` v1 event per committed row to the pg-boss queue in
 * db-queue. The seed loader, the queue probe and ledger totals, and
 * `POST /admin/reset` arrive in tasks 3.4-3.5.
 */

import { pathToFileURL } from "node:url";
import Fastify, { type FastifyInstance } from "fastify";
import { loadConfig, type LedgerConfig } from "./config.js";
import { createPgBossPublisher } from "./events/publisher.js";
import { createPostgresStore, type Store, type StoreStatus } from "./stores.js";
import { MAX_BATCH_BODY_BYTES } from "./transactions/contract.js";
import { createPrismaTransactionWriter } from "./transactions/prisma-writer.js";
import { registerTransactionRoutes } from "./transactions/routes.js";
import { createIngestService } from "./transactions/service.js";

export const SERVICE_NAME = "ledger";
export const SERVICE_VERSION = "0.1.0";

/** Body returned by `GET /health`. */
export interface HealthBody {
  ok: boolean;
  service: string;
  version: string;
  stores: StoreStatus[];
  error?: string;
}

/** Optional build overrides; tests silence the request log. */
export interface BuildServerOptions {
  logger?: boolean;
}

export function buildServer(
  config: LedgerConfig = loadConfig(),
  options: BuildServerOptions = {},
): FastifyInstance {
  const app = Fastify({ logger: options.logger ?? true, bodyLimit: MAX_BATCH_BODY_BYTES });

  // db-ledger is the only store `/health` probes in this phase; the queue is
  // transport for the publisher and gets its probe with task 3.4.
  const stores: Store[] = [
    createPostgresStore("ledger", "LEDGER_DATABASE_URL", config.ledgerDatabaseUrl),
  ];

  // Intake is the only writer; the Prisma client is created on the first
  // batch so a service without LEDGER_DATABASE_URL still boots and reports 503.
  const transactionWriter = createPrismaTransactionWriter(config.ledgerDatabaseUrl);

  // The publisher is created eagerly but connects lazily on the first batch, so
  // an unreachable db-queue costs a log line, not a failed request.
  const publisher = createPgBossPublisher({
    queueDatabaseUrl: config.queueDatabaseUrl,
    logger: app.log,
  });

  app.addHook("onClose", async () => {
    await Promise.all([
      ...stores.map((store) => store.close()),
      transactionWriter.close(),
      publisher.close(),
    ]);
  });

  app.get("/health", async (_request, reply) => {
    const statuses = await Promise.all(stores.map((store) => store.check()));
    const failed = statuses.filter((status) => !status.ok);

    if (failed.length > 0) {
      const error = failed
        .map((status) => `${status.name} store unavailable: ${status.error ?? "unknown error"}`)
        .join("; ");
      const body: HealthBody = {
        ok: false,
        service: SERVICE_NAME,
        version: SERVICE_VERSION,
        error,
        stores: statuses,
      };
      return reply.code(503).send(body);
    }

    const body: HealthBody = {
      ok: true,
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      stores: statuses,
    };
    return reply.code(200).send(body);
  });

  registerTransactionRoutes(app, {
    ingest: createIngestService(transactionWriter, publisher, app.log),
  });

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
