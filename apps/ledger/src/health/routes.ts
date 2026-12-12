/**
 * `GET /health` for the ledger service.
 *
 * The endpoint answers one question — can this service do its job — so it probes
 * both of its stores and, when they answer, reports the seeded totals:
 *
 * - `db-ledger` (`LEDGER_DATABASE_URL`): a `SELECT 1` probe plus the seeded row
 *   counts and the `LedgerMeta` seed identity;
 * - `db-queue` (`QUEUE_DATABASE_URL`): a `SELECT 1` probe against the pg-boss
 *   transport. A store that is not configured is *down*, never "healthy": the
 *   ledger cannot publish a single event without it, and a green health check
 *   with an unset queue URL would hide exactly the failure this endpoint exists
 *   to surface.
 *
 * Status contract:
 * - 200 `{ ok: true, database: "up", queue: "up", dataset, stores }`
 * - 503 `{ ok: false, database, queue, error, stores }` when either store is
 *   unset or unreachable, or when the totals query fails.
 *
 * The totals are reported as they are, so an empty (never seeded) ledger is a
 * *healthy* service with zero counts and `null` seed metadata. Health is about
 * reachability, not about the dataset being loaded.
 */

import type { FastifyInstance } from "fastify";
import type { LedgerTotals } from "../ledger-store.js";
import type { Store, StoreStatus } from "../stores.js";

/** Health-store key for `db-ledger`. */
export const LEDGER_STORE_NAME = "ledger";

/** Health-store key for `db-queue` (pg-boss transport only). */
export const QUEUE_STORE_NAME = "queue";

/** Seeded ledger totals as reported by health. */
export interface HealthDataset {
  transactions: number;
  /** Append-only outcome observations in `transaction_outcomes`. */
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
  /** Row count the fingerprint was computed over. */
  rowCount: number | null;
  /** ISO 8601 seed time; `null` when the ledger was never seeded. */
  seededAt: string | null;
  /** ISO 8601 last transaction occurrence time. */
  lastTransactionAt: string | null;
}

/** Body returned by `GET /health`. */
export interface HealthBody {
  ok: boolean;
  service: string;
  version: string;
  /** `db-ledger` connectivity. */
  database: "up" | "down";
  /** `db-queue` connectivity. */
  queue: "up" | "down";
  /** Per-store detail, in probe order. */
  stores: StoreStatus[];
  /** Seeded totals; present only on a 200. */
  dataset?: HealthDataset;
  /** Failure summary; present only on a 503. */
  error?: string;
}

export interface HealthRouteDeps {
  /** Service identity reported in every body. */
  service: string;
  version: string;
  /** The stores to probe; `db-ledger` and `db-queue`. */
  stores: readonly Store[];
  /** Seeded totals reader, queried only when every probe succeeded. */
  ledger: { totals(): Promise<LedgerTotals> };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function storeStatus(statuses: readonly StoreStatus[], name: string): "up" | "down" {
  const status = statuses.find((candidate) => candidate.name === name);
  return status?.ok === true ? "up" : "down";
}

function datasetBody(totals: LedgerTotals): HealthDataset {
  return {
    transactions: totals.transactions,
    outcomes: totals.outcomes,
    employees: totals.employees,
    merchants: totals.merchants,
    departments: totals.departments,
    totalAmountCents: totals.totalAmountCents,
    seed: totals.seed,
    featureVersion: totals.featureVersion,
    fingerprint: totals.fingerprint,
    rowCount: totals.rowCount,
    seededAt: totals.seededAt?.toISOString() ?? null,
    lastTransactionAt: totals.lastTransactionAt?.toISOString() ?? null,
  };
}

/**
 * Register `GET /health`.
 *
 * Probes run in parallel; the totals query runs only when both stores answered,
 * so a dead store costs one timeout instead of two.
 */
export function registerHealthRoutes(app: FastifyInstance, deps: HealthRouteDeps): void {
  app.get("/health", async (_request, reply) => {
    const statuses = await Promise.all(deps.stores.map((store) => store.check()));
    const failed = statuses.filter((status) => !status.ok);

    if (failed.length > 0) {
      const body: HealthBody = {
        ok: false,
        service: deps.service,
        version: deps.version,
        database: storeStatus(statuses, LEDGER_STORE_NAME),
        queue: storeStatus(statuses, QUEUE_STORE_NAME),
        error: failed
          .map((status) => `${status.name} store unavailable: ${status.error ?? "unknown error"}`)
          .join("; "),
        stores: statuses,
      };
      return reply.code(503).send(body);
    }

    try {
      const totals = await deps.ledger.totals();
      const body: HealthBody = {
        ok: true,
        service: deps.service,
        version: deps.version,
        database: "up",
        queue: "up",
        dataset: datasetBody(totals),
        stores: statuses,
      };
      return reply.code(200).send(body);
    } catch (error) {
      // The probe passed but the totals query did not: the store is not usable,
      // so this is a 503 with the database reported as down.
      const body: HealthBody = {
        ok: false,
        service: deps.service,
        version: deps.version,
        database: "down",
        queue: storeStatus(statuses, QUEUE_STORE_NAME),
        error: `${LEDGER_STORE_NAME} store unavailable: ${describeError(error)}`,
        stores: statuses,
      };
      return reply.code(503).send(body);
    }
  });
}
