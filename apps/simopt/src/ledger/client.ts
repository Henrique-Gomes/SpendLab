/**
 * Read-only client for the ledger service's totals (task 4.5).
 *
 * Lag is measured against the ledger: the analytics store can see how many rows
 * it has, but only the ledger knows how many transactions were committed. Simopt
 * never reads `db-ledger` — ownership is strict — so it asks the ledger service
 * over HTTP, at `LEDGER_URL`.
 *
 * The ledger's `GET /health` body is the only totals surface the service exposes
 * today (`dataset`: transaction, employee, merchant, and department counts, total
 * amount, and the `LedgerMeta` seed identity), so it is what this client reads.
 * That keeps the split honest with no new ledger endpoint, at the cost of one
 * extra probe-and-count round trip per health/summary request.
 *
 * **Unreachable ledger is not a simopt failure.** Simopt's own stores are
 * control, analytics, and queue; the ledger is a peer. A missing `LEDGER_URL`,
 * a refused connection, a timeout, a non-200 answer, or a body without totals
 * all resolve to `{ status: "unknown" }` with the reason, and the callers report
 * the ledger totals as `null` and lag as `null` — never as zero, because "no
 * data" and "no lag" must not look the same. This function never throws.
 */

import { LEDGER_URL_VAR } from "../config.js";

/** Health-reporting key for the ledger service. */
export const LEDGER_STATUS_UP = "up";

/** Health-reporting key for an unread ledger. */
export const LEDGER_STATUS_UNKNOWN = "unknown";

/** Bound the ledger round trip: health must answer even when the peer hangs. */
export const DEFAULT_LEDGER_TIMEOUT_MS = 2_000;

/** The ledger's seeded totals, as far as simopt needs them. */
export interface LedgerTotals {
  /** Committed transactions; the number lag is measured against. */
  transactions: number;
  employees: number;
  merchants: number;
  departments: number;
  totalAmountCents: number;
  /** `LedgerMeta.seed`; `null` when the ledger was never seeded. */
  seed: number | null;
  /** `LedgerMeta.featureVersion`; `null` when the ledger was never seeded. */
  featureVersion: string | null;
  /** Ledger-side dataset fingerprint; `null` when the ledger was never seeded. */
  fingerprint: string | null;
  /** Row count the fingerprint covers; `null` when the ledger was never seeded. */
  rowCount: number | null;
  /** ISO 8601 seed time; `null` when the ledger was never seeded. */
  seededAt: string | null;
  /** ISO 8601 newest transaction occurrence time; `null` when the ledger is empty. */
  lastTransactionAt: string | null;
}

/** What one read of the ledger concluded. */
export type LedgerRead =
  | { status: typeof LEDGER_STATUS_UP; totals: LedgerTotals }
  | { status: typeof LEDGER_STATUS_UNKNOWN; error: string };

/** The seam the routes depend on. `read()` never throws. */
export interface LedgerClient {
  read(): Promise<LedgerRead>;
}

export interface LedgerClientOptions {
  /** `LEDGER_URL`; `undefined` reports the ledger as unknown. */
  ledgerUrl: string | undefined;
  /** Round-trip budget; defaults to `DEFAULT_LEDGER_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** Test seam: replace `fetch`. */
  fetchImpl?: typeof fetch;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | null | undefined {
  if (value === null || value === undefined) {
    return null;
  }
  return typeof value === "string" ? value : undefined;
}

function optionalNumber(value: unknown): number | null | undefined {
  if (value === null || value === undefined) {
    return null;
  }
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Narrow the ledger's `dataset` block.
 *
 * Only the five counters are mandatory: they are what the ledger reports for any
 * reachable store. The seed identity fields may be `null` (an unseeded ledger),
 * so they are read leniently and dropped to `null` when malformed.
 */
function readTotals(body: unknown): LedgerTotals | undefined {
  if (!isRecord(body)) {
    return undefined;
  }
  const dataset = body.dataset;
  if (!isRecord(dataset)) {
    return undefined;
  }

  const counters = ["transactions", "employees", "merchants", "departments", "totalAmountCents"] as const;
  for (const field of counters) {
    if (typeof dataset[field] !== "number" || !Number.isFinite(dataset[field])) {
      return undefined;
    }
  }

  return {
    transactions: dataset.transactions as number,
    employees: dataset.employees as number,
    merchants: dataset.merchants as number,
    departments: dataset.departments as number,
    totalAmountCents: dataset.totalAmountCents as number,
    seed: optionalNumber(dataset.seed) ?? null,
    featureVersion: optionalString(dataset.featureVersion) ?? null,
    fingerprint: optionalString(dataset.fingerprint) ?? null,
    rowCount: optionalNumber(dataset.rowCount) ?? null,
    seededAt: optionalString(dataset.seededAt) ?? null,
    lastTransactionAt: optionalString(dataset.lastTransactionAt) ?? null,
  };
}

/** Build the health URL for a base URL, tolerating a trailing slash. */
function healthUrl(ledgerUrl: string): string {
  return `${ledgerUrl.replace(/\/+$/, "")}/health`;
}

/**
 * Create the ledger totals client.
 *
 * Nothing is contacted until `read()` is called, so a service without
 * `LEDGER_URL` boots and answers health with the ledger reported as unknown.
 */
export function createLedgerClient(options: LedgerClientOptions): LedgerClient {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LEDGER_TIMEOUT_MS;

  async function read(): Promise<LedgerRead> {
    const ledgerUrl = options.ledgerUrl;
    if (ledgerUrl === undefined || ledgerUrl.length === 0) {
      return { status: LEDGER_STATUS_UNKNOWN, error: `${LEDGER_URL_VAR} is not set` };
    }

    const fetchImpl = options.fetchImpl ?? fetch;
    let response: Response;
    try {
      response = await fetchImpl(healthUrl(ledgerUrl), {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      return { status: LEDGER_STATUS_UNKNOWN, error: describeError(error) };
    }

    if (!response.ok) {
      return {
        status: LEDGER_STATUS_UNKNOWN,
        error: `ledger health answered ${response.status} ${response.statusText}`.trim(),
      };
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      return { status: LEDGER_STATUS_UNKNOWN, error: describeError(error) };
    }

    const totals = readTotals(body);
    if (totals === undefined) {
      return {
        status: LEDGER_STATUS_UNKNOWN,
        error: "ledger health reported no dataset totals",
      };
    }
    return { status: LEDGER_STATUS_UP, totals };
  }

  return { read };
}
