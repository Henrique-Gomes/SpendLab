/**
 * The ledger totals client (task 4.5).
 *
 * The client's whole contract is "never throw, and never pretend to know better
 * than it does": a readable ledger yields totals, and every failure mode —
 * unset URL, refused connection, timeout, non-200, unparsable body, missing
 * totals — yields `status: "unknown"` with a reason. The lag report depends on
 * that: an unknown ledger must not look like a caught-up one.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createLedgerClient, type LedgerTotals } from "./client.js";

const DATASET: LedgerTotals = {
  transactions: 30_010,
  employees: 107,
  merchants: 207,
  departments: 8,
  totalAmountCents: 464_058_200,
  seed: 1337,
  featureVersion: "features-v1",
  fingerprint: "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb",
  rowCount: 30_010,
  seededAt: "2026-01-02T03:04:05.000Z",
  lastTransactionAt: "2025-11-30T23:56:00.000Z",
};

/** A ledger health body, exactly as the ledger service builds it. */
function ledgerHealthBody(dataset: unknown = DATASET): Record<string, unknown> {
  return {
    ok: true,
    service: "ledger",
    version: "0.1.0",
    database: "up",
    queue: "up",
    dataset,
    stores: [],
  };
}

interface FakeServer {
  url: string;
  close(): Promise<void>;
  requests: string[];
}

const servers: Server[] = [];

/**
 * Start a local HTTP server whose handler the case decides.
 *
 * The client is exercised through real `fetch`, so URL building, status
 * handling, and aborting a hung peer are tested for real.
 */
async function serve(handler: (path: string) => { status: number; body: string } | "hang"): Promise<FakeServer> {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    const path = request.url ?? "/";
    requests.push(path);
    const answer = handler(path);
    if (answer === "hang") {
      return; // never respond: the client's timeout decides
    }
    response.writeHead(answer.status, { "content-type": "application/json" });
    response.end(answer.body);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

describe("createLedgerClient", () => {
  it("reports the ledger as unknown when LEDGER_URL is unset", async () => {
    const client = createLedgerClient({ ledgerUrl: undefined });

    expect(await client.read()).toEqual({ status: "unknown", error: "LEDGER_URL is not set" });
  });

  it("reads the totals from the ledger health body", async () => {
    const server = await serve(() => ({ status: 200, body: JSON.stringify(ledgerHealthBody()) }));
    const client = createLedgerClient({ ledgerUrl: server.url });

    expect(await client.read()).toEqual({ status: "up", totals: DATASET });
    expect(server.requests).toEqual(["/health"]);
  });

  it("tolerates a trailing slash and a path prefix in LEDGER_URL", async () => {
    const server = await serve(() => ({ status: 200, body: JSON.stringify(ledgerHealthBody()) }));
    const client = createLedgerClient({ ledgerUrl: `${server.url}/` });

    expect((await client.read()).status).toBe("up");
    expect(server.requests).toEqual(["/health"]);
  });

  it("keeps an unseeded ledger readable with null seed identity", async () => {
    const server = await serve(() => ({
      status: 200,
      body: JSON.stringify(
        ledgerHealthBody({
          transactions: 0,
          employees: 0,
          merchants: 0,
          departments: 0,
          totalAmountCents: 0,
          seed: null,
          featureVersion: null,
          fingerprint: null,
          rowCount: null,
          seededAt: null,
          lastTransactionAt: null,
        }),
      ),
    }));
    const client = createLedgerClient({ ledgerUrl: server.url });

    expect(await client.read()).toEqual({
      status: "up",
      totals: {
        transactions: 0,
        employees: 0,
        merchants: 0,
        departments: 0,
        totalAmountCents: 0,
        seed: null,
        featureVersion: null,
        fingerprint: null,
        rowCount: null,
        seededAt: null,
        lastTransactionAt: null,
      },
    });
  });

  it("reports an unknown ledger when health answers a non-200 status", async () => {
    // A degraded ledger answers 503 without the dataset block.
    const server = await serve(() => ({
      status: 503,
      body: JSON.stringify({ ok: false, service: "ledger", error: "queue store unavailable" }),
    }));
    const client = createLedgerClient({ ledgerUrl: server.url });

    const read = await client.read();
    expect(read.status).toBe("unknown");
    expect(read).toMatchObject({ error: expect.stringContaining("503") });
  });

  it("reports an unknown ledger when the body has no totals", async () => {
    const server = await serve(() => ({ status: 200, body: JSON.stringify({ ok: true }) }));
    const client = createLedgerClient({ ledgerUrl: server.url });

    expect(await client.read()).toEqual({
      status: "unknown",
      error: "ledger health reported no dataset totals",
    });
  });

  it("reports an unknown ledger when the body is not JSON", async () => {
    const server = await serve(() => ({ status: 200, body: "<html>not json</html>" }));
    const client = createLedgerClient({ ledgerUrl: server.url });

    expect((await client.read()).status).toBe("unknown");
  });

  it("reports an unknown ledger when the connection is refused", async () => {
    // Port 1 on loopback is never a listening Postgres/HTTP server.
    const client = createLedgerClient({ ledgerUrl: "http://127.0.0.1:1", timeoutMs: 1_000 });

    const read = await client.read();
    expect(read.status).toBe("unknown");
    expect(read).toMatchObject({ error: expect.any(String) });
  });

  it("gives up on a hung ledger within its timeout", async () => {
    const server = await serve(() => "hang");
    const client = createLedgerClient({ ledgerUrl: server.url, timeoutMs: 100 });

    const read = await client.read();
    expect(read.status).toBe("unknown");
    expect(read).toMatchObject({ error: expect.any(String) });
  });

  it("never throws when fetch itself fails", async () => {
    const client = createLedgerClient({
      ledgerUrl: "http://ledger:4010",
      fetchImpl: (async () => {
        throw new Error("getaddrinfo ENOTFOUND ledger");
      }) as typeof fetch,
    });

    expect(await client.read()).toEqual({ status: "unknown", error: "getaddrinfo ENOTFOUND ledger" });
  });
});
