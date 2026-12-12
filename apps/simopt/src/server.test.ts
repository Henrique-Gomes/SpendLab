/**
 * Service boot and consumer wiring without any store.
 *
 * The contract the deployment relies on: a simopt process with no store URLs
 * still starts, answers `/health` with every store down, and never starts an
 * ingestion worker. Closing the app stops the consumer it never started.
 */

import { describe, expect, it } from "vitest";
import { buildServer, buildService, type HealthBody } from "./server.js";
import type { SimoptConfig } from "./config.js";

const UNCONFIGURED: SimoptConfig = {
  host: "127.0.0.1",
  port: 0,
  controlDatabaseUrl: undefined,
  analyticsDatabaseUrl: undefined,
  queueDatabaseUrl: undefined,
  ledgerUrl: undefined,
};

describe("simopt server without store URLs", () => {
  it("boots and reports every store down with 503", async () => {
    const app = buildServer(UNCONFIGURED, { logger: false });
    try {
      const response = await app.inject({ method: "GET", url: "/health" });

      expect(response.statusCode).toBe(503);
      const body = response.json() as HealthBody;
      expect(body).toMatchObject({ ok: false, service: "simopt", version: "0.1.0" });
      expect(body.stores.map((store) => [store.name, store.envVar, store.ok])).toEqual([
        ["control", "CONTROL_DATABASE_URL", false],
        ["analytics", "ANALYTICS_DATABASE_URL", false],
        ["queue", "QUEUE_DATABASE_URL", false],
      ]);
      expect(body.error).toContain("control store unavailable: CONTROL_DATABASE_URL is not set");
    } finally {
      await app.close();
    }
  });

  it("does not start an ingestion worker when the queue and analytics URLs are missing", async () => {
    const { app, ingestion } = buildService(UNCONFIGURED, { logger: false });
    try {
      const result = await ingestion.start();

      expect(result).toEqual({
        started: false,
        reason: "disabled",
        detail: "QUEUE_DATABASE_URL is not set",
      });
      expect(ingestion.state).toBe("stopped");
    } finally {
      // The onClose hook stops the consumer; a no-op here must not throw.
      await app.close();
    }

    expect(ingestion.state).toBe("stopped");
  });

  it("reports the analytics store down when only the queue URL is set", async () => {
    const { app, ingestion } = buildService(
      { ...UNCONFIGURED, queueDatabaseUrl: "postgresql://127.0.0.1:1/queue_verify" },
      { logger: false },
    );
    try {
      // No queue is reached: the analytics store is what disables consumption.
      expect(await ingestion.start()).toEqual({
        started: false,
        reason: "disabled",
        detail: "ANALYTICS_DATABASE_URL is not set",
      });

      const response = await app.inject({ method: "GET", url: "/health" });
      expect(response.statusCode).toBe(503);
      const body = response.json() as HealthBody;
      expect(body.stores.map((store) => [store.name, store.ok])).toEqual([
        ["control", false],
        ["analytics", false],
        ["queue", false],
      ]);
    } finally {
      await app.close();
    }
  });

  it("serves the data summary route with the stable envelope when analytics is unset", async () => {
    const app = buildServer(UNCONFIGURED, { logger: false });
    try {
      const response = await app.inject({ method: "GET", url: "/api/data/summary" });

      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({
        error: {
          code: "STORE_UNAVAILABLE",
          message: "analytics store unavailable: ANALYTICS_DATABASE_URL is not set",
        },
      });
    } finally {
      await app.close();
    }
  });

  it("serves the policy API with the control-store envelope when the URL is unset", async () => {
    const app = buildServer(UNCONFIGURED, { logger: false });
    try {
      const list = await app.inject({ method: "GET", url: "/api/policies" });
      expect(list.statusCode).toBe(503);
      expect(list.json()).toEqual({
        error: {
          code: "STORE_UNAVAILABLE",
          message: "control store unavailable: CONTROL_DATABASE_URL is not set",
        },
      });

      const detail = await app.inject({ method: "GET", url: "/api/policies/pol_corp_spend" });
      expect(detail.statusCode).toBe(503);
    } finally {
      await app.close();
    }
  });

  it("serves simulate, evaluate, and optimize with the store envelope when unconfigured", async () => {
    const app = buildServer(UNCONFIGURED, { logger: false });
    try {
      for (const [method, url, payload] of [
        ["POST", "/api/simulate", { policyVersionId: "pv_baseline" }],
        ["GET", "/api/evaluate?policyVersionId=pv_baseline&transactionId=txn_1", undefined],
        ["POST", "/api/optimize", { baselineVersionId: "pv_baseline" }],
      ] as const) {
        const response = await app.inject({
          method,
          url,
          ...(payload === undefined ? {} : { payload }),
        });
        expect(response.statusCode).toBe(503);
        expect(response.json()).toEqual({
          error: {
            code: "STORE_UNAVAILABLE",
            message: "control store unavailable: CONTROL_DATABASE_URL is not set",
          },
        });
      }
    } finally {
      await app.close();
    }
  });
});
