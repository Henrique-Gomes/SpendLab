import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { registerAdminRoutes, type ResetErrorBody } from "./routes.js";
import { ResetError, type ResetSummary, type ResetService } from "./reset.js";

const FINGERPRINT = "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb";

const SUMMARY: ResetSummary = {
  ok: true,
  dataset: {
    seed: 1337,
    featureVersion: "features-v1",
    fingerprint: FINGERPRINT,
    transactions: 30_010,
    outcomes: 20_472,
    employees: 107,
    merchants: 207,
    departments: 8,
    totalAmountCents: 464_058_200,
    seededAt: "2026-01-02T03:04:05.000Z",
    lastTransactionAt: "2025-11-30T23:56:00.000Z",
  },
  events: {
    purged: 30_010,
    outcomesPurged: 20_472,
    published: 30_010,
    failed: 0,
    outcomesPublished: 20_472,
    outcomesFailed: 0,
  },
  durationMs: 15_000,
};

const apps: FastifyInstance[] = [];

function buildApp(reset: ResetService): FastifyInstance {
  const app = Fastify({ logger: false });
  registerAdminRoutes(app, { reset });
  apps.push(app);
  return app;
}

interface FakeReset {
  reset: ResetService;
  calls(): number;
}

function service(behaviour: () => Promise<ResetSummary>): FakeReset {
  let calls = 0;
  return {
    calls: () => calls,
    reset: {
      async reset() {
        calls += 1;
        return behaviour();
      },
    },
  };
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe("POST /admin/reset", () => {
  it("returns 200 with the reset summary and needs no body", async () => {
    const fake = service(async () => SUMMARY);
    const app = buildApp(fake.reset);

    const response = await app.inject({ method: "POST", url: "/admin/reset" });

    expect(response.statusCode).toBe(200);
    expect(response.json() as ResetSummary).toEqual(SUMMARY);
    expect(fake.calls()).toBe(1);
  });

  it("ignores a request body: reset takes no parameters", async () => {
    const app = buildApp(service(async () => SUMMARY).reset);

    const response = await app.inject({
      method: "POST",
      url: "/admin/reset",
      payload: { anything: true },
    });

    expect(response.statusCode).toBe(200);
  });

  it("returns 500 with { ok: false, error } when the reset fails", async () => {
    const app = buildApp(
      service(async () => {
        throw new ResetError("queue purge failed: connect ECONNREFUSED");
      }).reset,
    );

    const response = await app.inject({ method: "POST", url: "/admin/reset" });

    expect(response.statusCode).toBe(500);
    expect(response.json() as ResetErrorBody).toEqual({
      ok: false,
      error: "queue purge failed: connect ECONNREFUSED",
    });
  });

  it("returns 500 for a non-Error rejection", async () => {
    const app = buildApp(
      service(async () => {
        throw "ledger is on fire";
      }).reset,
    );

    const response = await app.inject({ method: "POST", url: "/admin/reset" });

    expect(response.statusCode).toBe(500);
    expect(response.json() as ResetErrorBody).toEqual({ ok: false, error: "ledger is on fire" });
  });
});
