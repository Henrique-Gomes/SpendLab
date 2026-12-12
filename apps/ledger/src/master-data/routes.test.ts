import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import type { ErrorEnvelope } from "../transactions/contract.js";
import { MASTER_DATA_PATH, registerMasterDataRoutes } from "./routes.js";
import type { MasterData, MasterDataStore } from "./store.js";

/**
 * `GET /master-data` is a read: it lists the seeded master data in the shape the
 * transaction builder needs (ids, names, department, seniority, country, merchant
 * category/country/approved vendor), it answers 503 with the stable envelope when
 * the store fails, and it registers no write path.
 */

const SEEDED: MasterData = {
  departments: [
    { id: "dep_engineering", name: "Engineering" },
    { id: "dep_sales", name: "Sales" },
  ],
  employees: [
    {
      id: "emp_001",
      name: "Jordan Ellis",
      departmentId: "dep_engineering",
      departmentName: "Engineering",
      seniority: "senior",
      country: "US",
    },
    {
      id: "emp_002",
      name: "Avery Chen",
      departmentId: "dep_sales",
      departmentName: "Sales",
      seniority: "IC",
      country: "GB",
    },
  ],
  merchants: [
    {
      id: "mer_001",
      name: "Northwind Software",
      category: "software",
      country: "US",
      approvedVendor: false,
    },
    {
      id: "mer_002",
      name: "Acme Travel",
      category: "travel",
      country: "DE",
      approvedVendor: true,
    },
  ],
};

interface FakeStore {
  store: MasterDataStore;
  reads: number;
  closed: number;
}

function fakeStore(result: MasterData | Error = SEEDED): FakeStore {
  const fake: FakeStore = {
    reads: 0,
    closed: 0,
    store: {
      async read(): Promise<MasterData> {
        fake.reads += 1;
        if (result instanceof Error) {
          throw result;
        }
        return result;
      },
      async close(): Promise<void> {
        fake.closed += 1;
      },
    },
  };
  return fake;
}

const apps: FastifyInstance[] = [];

function buildApp(store: MasterDataStore): FastifyInstance {
  const app = Fastify({ logger: false });
  registerMasterDataRoutes(app, { store });
  apps.push(app);
  return app;
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe("GET /master-data", () => {
  it("lists the seeded departments, employees, and merchants", async () => {
    const fake = fakeStore();
    const response = await buildApp(fake.store).inject({
      method: "GET",
      url: MASTER_DATA_PATH,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json() as MasterData).toEqual(SEEDED);
    expect(fake.reads).toBe(1);
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("returns exactly the transaction-builder fields and nothing secret", async () => {
    const response = await buildApp(fakeStore().store).inject({
      method: "GET",
      url: "/master-data",
    });
    const body = response.json() as MasterData;

    // The employee carries the department name the payload needs, flattened.
    expect(Object.keys(body.employees[0]).sort()).toEqual([
      "country",
      "departmentId",
      "departmentName",
      "id",
      "name",
      "seniority",
    ]);
    expect(Object.keys(body.merchants[0]).sort()).toEqual([
      "approvedVendor",
      "category",
      "country",
      "id",
      "name",
    ]);
    expect(Object.keys(body.departments[0]).sort()).toEqual(["id", "name"]);

    // No connection string, credential, seed metadata, or transaction row.
    const text = response.body;
    for (const forbidden of ["postgresql://", "password", "fingerprint", "transactions"]) {
      expect(text).not.toContain(forbidden);
    }
  });

  it("answers an empty ledger with empty lists, not an error", async () => {
    const empty: MasterData = { departments: [], employees: [], merchants: [] };
    const response = await buildApp(fakeStore(empty).store).inject({
      method: "GET",
      url: "/master-data",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json() as MasterData).toEqual(empty);
  });

  it("answers 503 with the stable envelope when the store cannot be read", async () => {
    const response = await buildApp(
      fakeStore(new Error("connect ECONNREFUSED 127.0.0.1:5433")).store,
    ).inject({ method: "GET", url: "/master-data" });

    expect(response.statusCode).toBe(503);
    expect(response.json() as ErrorEnvelope).toEqual({
      error: {
        code: "STORE_UNAVAILABLE",
        message: "ledger store unavailable: connect ECONNREFUSED 127.0.0.1:5433",
      },
    });
  });

  it("answers 503 when the ledger URL is unset", async () => {
    const response = await buildApp(
      fakeStore(new Error("LEDGER_DATABASE_URL is not set")).store,
    ).inject({ method: "GET", url: "/master-data" });

    expect(response.statusCode).toBe(503);
    expect((response.json() as ErrorEnvelope).error).toEqual({
      code: "STORE_UNAVAILABLE",
      message: "ledger store unavailable: LEDGER_DATABASE_URL is not set",
    });
  });

  it("registers no write path on the listing", async () => {
    const fake = fakeStore();
    const app = buildApp(fake.store);

    for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
      const response = await app.inject({
        method,
        url: "/master-data",
        payload: method === "DELETE" ? undefined : { employees: [] },
      });
      expect(response.statusCode, `${method} /master-data`).toBe(404);
    }
    expect(fake.reads).toBe(0);
  });

  it("reads through the store on every request, never caching a snapshot", async () => {
    const fake = fakeStore();
    const app = buildApp(fake.store);

    await app.inject({ method: "GET", url: "/master-data" });
    await app.inject({ method: "GET", url: "/master-data" });

    expect(fake.reads).toBe(2);
  });
});
