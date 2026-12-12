/**
 * Simulator/optimizer service entry point.
 *
 * Phase 2.3 scope: a Fastify skeleton with `GET /health` that probes db-control,
 * db-analytics, and the db-queue connection. Prisma schemas, the ingestion
 * consumer, watermark/lag, the policy API, simulation, evaluation,
 * optimization, `POST /admin/drain`, and `POST /admin/reset` arrive in task
 * group 4.
 */

import { pathToFileURL } from "node:url";
import Fastify, { type FastifyInstance } from "fastify";
import { loadConfig, type SimoptConfig } from "./config.js";
import { createPostgresStore, type Store, type StoreStatus } from "./stores.js";

export const SERVICE_NAME = "simopt";
export const SERVICE_VERSION = "0.1.0";

/** Body returned by `GET /health`. */
export interface HealthBody {
  ok: boolean;
  service: string;
  version: string;
  stores: StoreStatus[];
  error?: string;
}

export function buildServer(config: SimoptConfig = loadConfig()): FastifyInstance {
  // Simopt owns the control and analytics stores and connects to the queue for
  // queue operations only. The queue probe is a plain connectivity check until
  // the pg-boss consumer lands in task group 4.
  const stores: Store[] = [
    createPostgresStore("control", "CONTROL_DATABASE_URL", config.controlDatabaseUrl),
    createPostgresStore("analytics", "ANALYTICS_DATABASE_URL", config.analyticsDatabaseUrl),
    createPostgresStore("queue", "QUEUE_DATABASE_URL", config.queueDatabaseUrl),
  ];

  const app = Fastify({ logger: true });

  app.addHook("onClose", async () => {
    await Promise.all(stores.map((store) => store.close()));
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

  return app;
}

async function start(config: SimoptConfig = loadConfig()): Promise<void> {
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
