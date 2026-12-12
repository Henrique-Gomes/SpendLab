/**
 * Ledger service reads for the web UI.
 *
 * The web app needs one thing from the ledger: the pipeline 5.3 panel shows the
 * ledger's committed totals next to the analytics row count and lag. The
 * ledger's only totals surface is its own `GET /health` (the same body simopt
 * reads at its `LEDGER_URL`), so that is what these helpers call.
 *
 * Base URL: `LEDGER_URL`, default `http://127.0.0.1:4010` (the ledger's own
 * default port). The browser reaches the same endpoint through the
 * `/ledger/*` rewrite; server components call the service directly.
 *
 * An unreachable or unhealthy ledger is **not** a page failure: the ledger is a
 * peer service, and the sandbox view must still render with its analytics state.
 * `getLedgerStatus()` therefore never throws — it resolves to `up` with the
 * totals or to `unknown` with the reason, and never reports "zero transactions"
 * for an unread ledger. `getLedgerHealth()` is the raw form for callers that want
 * the per-store detail.
 */

import {
  expectRecord,
  invalidBody,
  joinServiceUrl,
  readServiceUrl,
  requestServiceJson,
} from "./http";
import type { LedgerDataset, LedgerHealthBody, LedgerStatus } from "./types";

/** Environment variable holding the ledger base URL (also read by simopt). */
export const LEDGER_URL_VAR = "LEDGER_URL";

/** Default ledger base URL: the service's loopback port. */
export const DEFAULT_LEDGER_URL = "http://127.0.0.1:4010";

const SERVICE = "ledger";

/** The counters every reachable ledger reports, seeded or not. */
const COUNTERS = ["transactions", "employees", "merchants", "departments", "totalAmountCents"] as const;

/** Resolve the ledger base URL (`LEDGER_URL`, trailing slash removed). */
export function ledgerBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  return readServiceUrl(LEDGER_URL_VAR, DEFAULT_LEDGER_URL, env);
}

/**
 * Narrow the `dataset` block.
 *
 * Only the counters are mandatory: they exist for any reachable ledger. The seed
 * identity fields may legitimately be `null` (a never-seeded ledger), so a
 * malformed optional field is dropped to `null` instead of failing the read.
 */
function readLedgerDataset(health: LedgerHealthBody): LedgerDataset | undefined {
  const dataset: unknown = health.dataset;
  if (typeof dataset !== "object" || dataset === null || Array.isArray(dataset)) {
    return undefined;
  }
  const record = dataset as Record<string, unknown>;
  for (const field of COUNTERS) {
    if (typeof record[field] !== "number" || !Number.isFinite(record[field])) {
      return undefined;
    }
  }

  const optionalString = (value: unknown): string | null =>
    typeof value === "string" ? value : null;
  const optionalNumber = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) ? value : null;

  return {
    transactions: record.transactions as number,
    employees: record.employees as number,
    merchants: record.merchants as number,
    departments: record.departments as number,
    totalAmountCents: record.totalAmountCents as number,
    seed: optionalNumber(record.seed),
    featureVersion: optionalString(record.featureVersion),
    fingerprint: optionalString(record.fingerprint),
    rowCount: optionalNumber(record.rowCount),
    seededAt: optionalString(record.seededAt),
    lastTransactionAt: optionalString(record.lastTransactionAt),
  };
}

/**
 * The ledger's `GET /health` body.
 *
 * Both `200` (stores up, totals present) and `503` (a store is down) are
 * accepted: the failing body names the store and the probe error. A transport
 * failure or a non-health body throws `ServiceError`.
 */
export async function getLedgerHealth(): Promise<LedgerHealthBody> {
  const body = expectRecord(
    SERVICE,
    "GET /health",
    await requestServiceJson({
      service: SERVICE,
      url: joinServiceUrl(ledgerBaseUrl(), "/health"),
      acceptStatuses: [503],
    }),
  );
  if (typeof body.ok !== "boolean") {
    throw invalidBody(SERVICE, "GET /health did not return an ok flag");
  }
  return body as unknown as LedgerHealthBody;
}

/**
 * The ledger totals, or why they are unknown. Never throws.
 *
 * `up` with the seeded totals when the ledger answered with a dataset; `unknown`
 * with the reason when it is unset/unreachable (`ServiceError` message) or
 * answered without totals (a `503` body or a malformed dataset).
 */
export async function getLedgerStatus(): Promise<LedgerStatus> {
  let health: LedgerHealthBody;
  try {
    health = await getLedgerHealth();
  } catch (error) {
    return { status: "unknown", error: error instanceof Error ? error.message : String(error) };
  }

  const dataset = readLedgerDataset(health);
  if (dataset === undefined) {
    return {
      status: "unknown",
      error: health.error ?? "ledger health reported no dataset totals",
    };
  }
  return { status: "up", dataset };
}
