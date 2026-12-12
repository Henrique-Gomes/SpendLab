/**
 * Admin route contract (task 4.6).
 *
 * | Path | Success | Failure |
 * | --- | --- | --- |
 * | `POST /admin/drain` | `200` `DrainSummary` | `500` `{ error: { code: "DRAIN_FAILED" } }` |
 * | `POST /admin/reset` | `200` `ResetSummary` | `500` `{ error: { code: "RESET_FAILED" } }` |
 * | `POST /api/data/reset` | the same body as `/admin/reset` | the same envelope |
 *
 * The product path and the internal path share one implementation and one error
 * envelope, so the data screen and the golden path read the same contract. There
 * is no request body, no run id, no progress, and no cancel: the response is the
 * outcome.
 */

import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import type { DrainSummary } from "./drain.js";
import type { ErrorEnvelope } from "../http/errors.js";
import type { ResetSummary } from "./reset.js";
import {
  ADMIN_DRAIN_PATH,
  ADMIN_RESET_PATH,
  DATA_RESET_PATH,
  registerAdminRoutes,
} from "./routes.js";

const DRAIN: DrainSummary = {
  ok: true,
  processed: 30_010,
  received: 30_010,
  dropped: 0,
  outcomeProcessed: 0,
  outcomeReceived: 0,
  outcomeDropped: 0,
  batches: 16,
  featureRows: 30_010,
  outcomeRows: 0,
  fingerprint: "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb",
  lag: 0,
  outcomeLag: 0,
  durationMs: 75_000,
};

const RESET: ResetSummary = {
  ok: true,
  cleared: {
    purgedEvents: 30_010,
    purgedOutcomeEvents: 0,
    featureRows: 30_010,
    outcomeRows: 0,
    processedEvents: 30_010,
    outcomeProcessedEvents: 0,
    drafts: 2,
    versions: 3,
    baselineRestored: true,
  },
  ledger: {
    dataset: {
      seed: 1337,
      featureVersion: "features-v1",
      fingerprint: "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb",
      transactions: 30_010,
      outcomes: 0,
      employees: 107,
      merchants: 207,
      departments: 8,
      totalAmountCents: 464_058_200,
      seededAt: "2026-01-02T03:04:05.000Z",
      lastTransactionAt: "2025-11-30T23:56:00.000Z",
    },
    events: { purged: 0, published: 30_010, failed: 0 },
    durationMs: 12_000,
  },
  drain: DRAIN,
  lag: 0,
  outcomeLag: 0,
  durationMs: 88_000,
};

const apps: FastifyInstance[] = [];

function buildApp(options: { drainError?: Error; resetError?: Error } = {}): FastifyInstance {
  const app = Fastify({ logger: false });
  registerAdminRoutes(app, {
    drain: {
      async drain(): Promise<DrainSummary> {
        if (options.drainError) throw options.drainError;
        return DRAIN;
      },
    },
    reset: {
      async reset(): Promise<ResetSummary> {
        if (options.resetError) throw options.resetError;
        return RESET;
      },
    },
  });
  apps.push(app);
  return app;
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe("POST /admin/drain", () => {
  it("returns the drain summary with the processed count and lag", async () => {
    const response = await buildApp().inject({ method: "POST", url: ADMIN_DRAIN_PATH });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(DRAIN);
  });

  it("returns 500 with the stable envelope when the drain fails", async () => {
    const response = await buildApp({ drainError: new Error("QUEUE_DATABASE_URL is not set") }).inject({
      method: "POST",
      url: ADMIN_DRAIN_PATH,
    });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: { code: "DRAIN_FAILED", message: "QUEUE_DATABASE_URL is not set" },
    } satisfies ErrorEnvelope);
  });
});

describe.each([
  ["internal admin path", ADMIN_RESET_PATH],
  ["product data path", DATA_RESET_PATH],
])("POST %s", (_label, path) => {
  it("returns the reset summary", async () => {
    const response = await buildApp().inject({ method: "POST", url: path });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(RESET);
  });

  it("returns 500 with the stable envelope when a reset step fails", async () => {
    const response = await buildApp({ resetError: new Error("ledger reset failed: 500") }).inject({
      method: "POST",
      url: path,
    });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: { code: "RESET_FAILED", message: "ledger reset failed: 500" },
    } satisfies ErrorEnvelope);
  });

  it("rejects GET: both resets are POST-only", async () => {
    const response = await buildApp().inject({ method: "GET", url: path });

    expect(response.statusCode).toBe(404);
  });
});

describe("drain is not a job lifecycle", () => {
  it("answers POST only", async () => {
    const response = await buildApp().inject({ method: "GET", url: ADMIN_DRAIN_PATH });

    expect(response.statusCode).toBe(404);
  });

  it("has no status, progress, or cancel route", async () => {
    const app = buildApp();

    for (const url of [
      "/admin/drain/status",
      "/admin/drain/progress",
      "/admin/reset/status",
      "/admin/cancel",
    ]) {
      const response = await app.inject({ method: "POST", url });
      expect(response.statusCode, url).toBe(404);
    }
  });
});
