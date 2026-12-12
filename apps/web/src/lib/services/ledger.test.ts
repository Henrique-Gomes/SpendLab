import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getLedgerHealth, getLedgerStatus } from "./ledger";

/**
 * The ledger helpers must never make a page fail because the peer service is
 * down, so the interesting cases are the non-200 and unreachable ones.
 */

const dataset = {
  transactions: 30_010,
  employees: 107,
  merchants: 207,
  departments: 8,
  totalAmountCents: 464_058_200,
  seed: 1_337,
  featureVersion: "features-v1",
  fingerprint: "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb",
  rowCount: 30_010,
  seededAt: "2026-01-01T00:00:00.000Z",
  lastTransactionAt: "2025-11-30T23:56:00.000Z",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Stub `fetch` with a JSON body; a fresh `Response` is built per call. */
function stubJson(body: unknown, status = 200): void {
  fetchMock.mockImplementation(async () => jsonResponse(body, status));
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("LEDGER_URL", "http://ledger.test");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function firstCall(): { url: string; init: RequestInit } {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  return { url, init };
}

describe("getLedgerStatus", () => {
  it("reports up with the seeded totals from GET /health", async () => {
    stubJson({ ok: true, service: "ledger", database: "up", queue: "up", stores: [], dataset });

    await expect(getLedgerStatus()).resolves.toEqual({ status: "up", dataset });

    const { url, init } = firstCall();
    expect(url).toBe("http://ledger.test/health");
    expect(init).toMatchObject({ cache: "no-store" });
  });

  it("reports unknown with the service error on a 503 health body", async () => {
    stubJson(
      {
        ok: false,
        service: "ledger",
        database: "up",
        queue: "down",
        stores: [],
        error: "queue store unavailable: QUEUE_DATABASE_URL is not set",
      },
      503,
    );

    await expect(getLedgerStatus()).resolves.toEqual({
      status: "unknown",
      error: "queue store unavailable: QUEUE_DATABASE_URL is not set",
    });
  });

  it("reports unknown when the ledger is unreachable", async () => {
    fetchMock.mockImplementation(async () => {
      throw new TypeError("fetch failed");
    });

    const status = await getLedgerStatus();
    expect(status.status).toBe("unknown");
    expect(status.status === "unknown" ? status.error : "").toContain("ledger is unreachable");
  });

  it("reports unknown when a 200 body carries no totals", async () => {
    stubJson({ ok: true, service: "ledger", database: "up", queue: "up", stores: [] });

    await expect(getLedgerStatus()).resolves.toEqual({
      status: "unknown",
      error: "ledger health reported no dataset totals",
    });
  });

  it("drops malformed optional seed fields to null instead of failing", async () => {
    stubJson({
      ok: true,
      service: "ledger",
      database: "up",
      queue: "up",
      stores: [],
      dataset: { ...dataset, seed: "1337", fingerprint: 42, seededAt: 7, lastTransactionAt: null },
    });

    const status = await getLedgerStatus();
    expect(status).toEqual({
      status: "up",
      dataset: { ...dataset, seed: null, fingerprint: null, seededAt: null, lastTransactionAt: null },
    });
  });

  it("uses the default ledger URL when LEDGER_URL is unset", async () => {
    vi.stubEnv("LEDGER_URL", "");
    stubJson({ ok: true, service: "ledger", database: "up", queue: "up", stores: [], dataset });

    await getLedgerStatus();
    expect(firstCall().url).toBe("http://127.0.0.1:4010/health");
  });
});

describe("getLedgerHealth", () => {
  it("returns a 503 health body without throwing", async () => {
    const body = {
      ok: false,
      service: "ledger",
      version: "0.1.0",
      database: "down",
      queue: "down",
      stores: [],
      error: "ledger store unavailable: LEDGER_DATABASE_URL is not set",
    };
    stubJson(body, 503);

    await expect(getLedgerHealth()).resolves.toMatchObject({ ok: false, database: "down" });
  });

  it("rejects a body without the ok flag", async () => {
    stubJson({ service: "ledger" });
    await expect(getLedgerHealth()).rejects.toMatchObject({ code: "INVALID_BODY", service: "ledger" });
  });
});
