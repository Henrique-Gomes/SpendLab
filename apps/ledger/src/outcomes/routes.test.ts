import Fastify, { type FastifyInstance, type LightMyRequestResponse } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import type { ErrorEnvelope } from "../transactions/contract.js";
import { StoreUnavailableError } from "../transactions/errors.js";
import { buildServer } from "../server.js";
import type { OutcomeResponse, ParsedOutcomeObservation, TransactionOutcomeRecord } from "./contract.js";
import { registerOutcomeRoutes } from "./routes.js";
import type { OutcomeService } from "./service.js";

const validBody = {
  source: "chargeback",
  outcome: "bad",
  riskType: "velocity",
  observedAt: "2025-04-14T10:32:00.000Z",
  amountCents: 4_200,
};

const committed: TransactionOutcomeRecord = {
  id: "out_0001",
  transactionId: "txn_000001",
  source: "chargeback",
  outcome: "bad",
  riskType: "velocity",
  observedAt: new Date("2025-04-14T10:32:00.000Z"),
  amountCents: 4_200,
  createdAt: new Date("2025-04-14T10:33:00.000Z"),
};

interface FakeOutcome {
  service: OutcomeService;
  calls: { transactionId: string; observation: ParsedOutcomeObservation }[];
}

function fakeOutcome(
  result: Awaited<ReturnType<OutcomeService["append"]>> = {
    status: "created",
    outcome: committed,
    published: { enqueued: 1, failed: 0, errors: [] },
  },
): FakeOutcome {
  const calls: FakeOutcome["calls"] = [];
  return {
    calls,
    service: {
      async append(transactionId, observation) {
        calls.push({ transactionId, observation });
        return result;
      },
      async appendMany(observations) {
        calls.push({
          transactionId: observations[0]?.transactionId ?? "",
          observation: {
            source: observations[0]?.source ?? "chargeback",
            outcome: observations[0]?.outcome ?? "bad",
            riskType: observations[0]?.riskType ?? "none",
            observedAt: observations[0]?.observedAt ?? new Date(0),
            amountCents: observations[0]?.amountCents ?? null,
          },
        });
        return { created: [committed], missing: [], published: { enqueued: 1, failed: 0, errors: [] } };
      },
    },
  };
}

function failingOutcome(error: Error): OutcomeService {
  return {
    async append() {
      throw error;
    },
    async appendMany() {
      throw error;
    },
  };
}

const apps: FastifyInstance[] = [];

function buildApp(outcomes: OutcomeService): FastifyInstance {
  const app = Fastify({ logger: false });
  registerOutcomeRoutes(app, { outcomes });
  apps.push(app);
  return app;
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function post(
  app: FastifyInstance,
  transactionId: string,
  payload: unknown = validBody,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: "POST",
    url: `/transactions/${transactionId}/outcomes`,
    payload: payload as object,
  });
}

function errorOf(response: { json(): unknown }): ErrorEnvelope["error"] {
  return (response.json() as ErrorEnvelope).error;
}

describe("POST /transactions/:id/outcomes", () => {
  it("returns 201 with the committed observation", async () => {
    const fake = fakeOutcome();
    const app = buildApp(fake.service);

    const response = await post(app, "txn_000001");

    expect(response.statusCode).toBe(201);
    expect(response.json() as OutcomeResponse).toEqual({
      id: "out_0001",
      transactionId: "txn_000001",
      source: "chargeback",
      outcome: "bad",
      riskType: "velocity",
      observedAt: "2025-04-14T10:32:00.000Z",
      amountCents: 4_200,
      createdAt: "2025-04-14T10:33:00.000Z",
    });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]).toMatchObject({
      transactionId: "txn_000001",
      observation: {
        source: "chargeback",
        outcome: "bad",
        riskType: "velocity",
        observedAt: new Date("2025-04-14T10:32:00.000Z"),
        amountCents: 4_200,
      },
    });
  });

  it("returns 404 and stores nothing when the transaction does not exist", async () => {
    const fake = fakeOutcome({ status: "not_found" });
    const app = buildApp(fake.service);

    const response = await post(app, "txn_missing");

    expect(response.statusCode).toBe(404);
    expect(errorOf(response).code).toBe("TRANSACTION_NOT_FOUND");
    expect(fake.calls).toHaveLength(1);
  });

  it("returns 400 for an invalid observation and never calls the service", async () => {
    const fake = fakeOutcome();
    const app = buildApp(fake.service);

    const response = await post(app, "txn_000001", {
      ...validBody,
      source: "assumed_clean",
      amountCents: -5,
    });

    expect(response.statusCode).toBe(400);
    const error = errorOf(response);
    expect(error.code).toBe("INVALID_OUTCOME");
    expect(error.details?.map((issue) => issue.field)).toEqual(["source", "amountCents"]);
    expect(fake.calls).toHaveLength(0);
  });

  it("returns 400 for malformed JSON with the stable envelope", async () => {
    const fake = fakeOutcome();
    const app = buildApp(fake.service);

    const response = await app.inject({
      method: "POST",
      url: "/transactions/txn_000001/outcomes",
      headers: { "content-type": "application/json" },
      payload: "{\"source\":",
    });

    expect(response.statusCode).toBe(400);
    expect(errorOf(response).code).toBe("INVALID_OUTCOME");
    expect(fake.calls).toHaveLength(0);
  });

  it("returns 503 when the ledger store is unavailable", async () => {
    const app = buildApp(
      failingOutcome(new StoreUnavailableError("LEDGER_DATABASE_URL is not set")),
    );

    const response = await post(app, "txn_000001");

    expect(response.statusCode).toBe(503);
    expect(errorOf(response).code).toBe("STORE_UNAVAILABLE");
  });

  it("returns 500 when persistence fails unexpectedly", async () => {
    const app = buildApp(failingOutcome(new Error("connection reset")));

    const response = await post(app, "txn_000001");

    expect(response.statusCode).toBe(500);
    expect(errorOf(response).code).toBe("OUTCOME_FAILED");
  });

  it("is wired into buildServer and answers 503 without a database URL", async () => {
    const app = buildServer(
      { host: "127.0.0.1", port: 0, ledgerDatabaseUrl: undefined, queueDatabaseUrl: undefined },
      { logger: false },
    );
    apps.push(app);

    const response = await post(app, "txn_000001");

    expect(response.statusCode).toBe(503);
    expect(errorOf(response).code).toBe("STORE_UNAVAILABLE");
  });
});
