/**
 * Client for the ledger service: totals for lag, and reset for the sandbox.
 *
 * Lag is measured against the ledger: the analytics store can see how many rows
 * it has, but only the ledger knows how many transactions were committed. Simopt
 * never reads `db-ledger` — ownership is strict — so it asks the ledger service
 * over HTTP, at `LEDGER_URL`.
 *
 * The ledger's `GET /health` body is the only totals surface the service exposes
 * today (`dataset`: transaction and source-outcome counts, employee, merchant,
 * and department counts, total amount, and the `LedgerMeta` seed identity), so it
 * is what `read()` reads. The outcome count is what outcome lag is measured
 * against; a ledger that does not report it is read as zero outcomes.
 * That keeps the split honest with no new ledger endpoint, at the cost of one
 * extra probe-and-count round trip per health/summary request.
 *
 * `reset()` is the write direction: `POST /admin/reset` is the ledger's own
 * truncate/reseed/republish orchestration, and simopt's reset calls it after it
 * has paused ingestion, purged the queue, truncated analytics, and cleared
 * control drafts. The ledger stays the only service that writes `db-ledger`.
 *
 * **Unreachable ledger is not a simopt failure.** Simopt's own stores are
 * control, analytics, and queue; the ledger is a peer. A missing `LEDGER_URL`,
 * a refused connection, a timeout, a non-200 answer, or a body without totals
 * all resolve to `{ status: "unknown" }` with the reason, and the callers report
 * the ledger totals as `null` and lag as `null` — never as zero, because "no
 * data" and "no lag" must not look the same. `read()` never throws. `reset()`
 * does throw, on purpose: a reset that could not reseed the ledger must fail the
 * caller's request.
 */

import { LEDGER_URL_VAR } from "../config.js";

/** Health-reporting key for the ledger service. */
export const LEDGER_STATUS_UP = "up";

/** Health-reporting key for an unread ledger. */
export const LEDGER_STATUS_UNKNOWN = "unknown";

/** Bound the ledger round trip: health must answer even when the peer hangs. */
export const DEFAULT_LEDGER_TIMEOUT_MS = 2_000;

/**
 * Bound the ledger's reset round trip.
 *
 * The ledger's reset truncates, reseeds 30,010 transactions through its own
 * ingest path, and publishes 30,010 events, which takes tens of seconds. Ten
 * minutes bounds a hung peer without failing a slow machine; it is not a target.
 */
export const DEFAULT_LEDGER_RESET_TIMEOUT_MS = 600_000;

/** The ledger's seeded totals, as far as simopt needs them. */
export interface LedgerTotals {
  /** Committed transactions; the number transaction lag is measured against. */
  transactions: number;
  /** Append-only source outcomes; the number outcome lag is measured against. */
  outcomes: number;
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
  /**
   * Run the ledger's `POST /admin/reset` and return its summary.
   *
   * Unlike `read()` this **throws** when the ledger is unreachable or refuses
   * the reset: a reset that could not reseed the ledger must fail the caller's
   * request instead of looking like a successful one.
   */
  reset(): Promise<LedgerResetSummary>;
}

/** The ledger's dataset identity after its reset. */
export interface LedgerResetDataset {
  seed: number | null;
  featureVersion: string | null;
  /** Deterministic fingerprint of the committed rows (the seed contract). */
  fingerprint: string;
  transactions: number;
  /** Source outcomes the reseed committed; the replica must match after a drain. */
  outcomes: number;
  employees: number;
  merchants: number;
  departments: number;
  totalAmountCents: number;
  seededAt: string | null;
  lastTransactionAt: string | null;
}

/** The ledger's event counts after its reset. */
export interface LedgerResetEvents {
  /** Events the queue held before the ledger purged it. */
  purged: number;
  /** Events the reseed published; one per accepted transaction. */
  published: number;
  /** Events the reseed could not publish; the ledger fails its own reset above 0. */
  failed: number;
}

/** `POST /admin/reset` on the ledger, narrowed to what simopt verifies. */
export interface LedgerResetSummary {
  dataset: LedgerResetDataset;
  events: LedgerResetEvents;
  durationMs: number;
}

export interface LedgerClientOptions {
  /** `LEDGER_URL`; `undefined` reports the ledger as unknown. */
  ledgerUrl: string | undefined;
  /** Round-trip budget; defaults to `DEFAULT_LEDGER_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** Reset round-trip budget; defaults to `DEFAULT_LEDGER_RESET_TIMEOUT_MS`. */
  resetTimeoutMs?: number;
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
    // Older ledgers (phase 1) report no outcome count; treat it as zero so a
    // reachable ledger never blanks the whole block.
    outcomes: optionalNumber(dataset.outcomes) ?? 0,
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

/** Build the reset URL for a base URL, tolerating a trailing slash. */
function resetUrl(ledgerUrl: string): string {
  return `${ledgerUrl.replace(/\/+$/, "")}/admin/reset`;
}

/**
 * Read the ledger's reset summary.
 *
 * The reset summary is required — it is what the caller verifies the sandbox
 * against — so unlike the health totals this is strict: `dataset.fingerprint`
 * and `dataset.transactions` (the seed contract) and `events.published`/
 * `events.failed` (the event stream) must be present, and a body without them
 * fails the reset instead of yielding a half-known summary.
 */
function readResetSummary(body: unknown): LedgerResetSummary | undefined {
  if (!isRecord(body) || body.ok !== true) {
    return undefined;
  }
  const dataset = body.dataset;
  const events = body.events;
  if (!isRecord(dataset) || !isRecord(events)) {
    return undefined;
  }
  if (
    typeof dataset.fingerprint !== "string" ||
    typeof dataset.transactions !== "number" ||
    !Number.isFinite(dataset.transactions) ||
    typeof events.published !== "number" ||
    !Number.isFinite(events.published) ||
    typeof events.failed !== "number" ||
    !Number.isFinite(events.failed)
  ) {
    return undefined;
  }

  return {
    dataset: {
      seed: optionalNumber(dataset.seed) ?? null,
      featureVersion: optionalString(dataset.featureVersion) ?? null,
      fingerprint: dataset.fingerprint,
      transactions: dataset.transactions,
      outcomes: optionalNumber(dataset.outcomes) ?? 0,
      employees: optionalNumber(dataset.employees) ?? 0,
      merchants: optionalNumber(dataset.merchants) ?? 0,
      departments: optionalNumber(dataset.departments) ?? 0,
      totalAmountCents: optionalNumber(dataset.totalAmountCents) ?? 0,
      seededAt: optionalString(dataset.seededAt) ?? null,
      lastTransactionAt: optionalString(dataset.lastTransactionAt) ?? null,
    },
    events: {
      purged: optionalNumber(events.purged) ?? 0,
      published: events.published,
      failed: events.failed,
    },
    durationMs: optionalNumber(body.durationMs) ?? 0,
  };
}

/** The `error` string a failed ledger admin call carries, when it has one. */
function failureMessage(body: unknown): string | undefined {
  return isRecord(body) && typeof body.error === "string" ? body.error : undefined;
}

/**
 * Create the ledger totals client.
 *
 * Nothing is contacted until `read()` or `reset()` is called, so a service
 * without `LEDGER_URL` boots and answers health with the ledger reported as
 * unknown.
 */
export function createLedgerClient(options: LedgerClientOptions): LedgerClient {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LEDGER_TIMEOUT_MS;
  const resetTimeoutMs = options.resetTimeoutMs ?? DEFAULT_LEDGER_RESET_TIMEOUT_MS;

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

  async function reset(): Promise<LedgerResetSummary> {
    const ledgerUrl = options.ledgerUrl;
    if (ledgerUrl === undefined || ledgerUrl.length === 0) {
      throw new Error(`${LEDGER_URL_VAR} is not set`);
    }

    const fetchImpl = options.fetchImpl ?? fetch;
    let response: Response;
    try {
      response = await fetchImpl(resetUrl(ledgerUrl), {
        method: "POST",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(resetTimeoutMs),
      });
    } catch (error) {
      throw new Error(`ledger reset request failed: ${describeError(error)}`);
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      // A non-JSON body is reported through the status below; a 200 without the
      // summary is a malformed ledger answer, not a silent success.
      throw new Error(
        `ledger reset answered ${response.status} ${response.statusText}`.trim() +
          " without a JSON body",
      );
    }

    if (!response.ok) {
      const detail = failureMessage(body);
      const status = `${response.status} ${response.statusText}`.trim();
      throw new Error(`ledger reset answered ${status}${detail === undefined ? "" : `: ${detail}`}`);
    }

    const summary = readResetSummary(body);
    if (summary === undefined) {
      throw new Error("ledger reset reported no dataset and event summary");
    }
    return summary;
  }

  return { read, reset };
}
