/**
 * `GET /health` for the simulator/optimizer service (task 4.5).
 *
 * The endpoint answers one question — can this service do its job, and how far
 * behind is its analytics store — so it probes its three stores and, when they
 * answer, reports the pipeline state:
 *
 * - `db-control` (`CONTROL_DATABASE_URL`): a `SELECT 1` probe;
 * - `db-analytics` (`ANALYTICS_DATABASE_URL`): a `SELECT 1` probe plus the
 *   `FeatureMeta` dataset metadata, the `IngestState` watermark, the feature-row
 *   count, and the analytics transaction totals;
 * - `db-queue` (`QUEUE_DATABASE_URL`): a `SELECT 1` probe against the pg-boss
 *   transport simopt consumes from.
 *
 * A store that is not configured is *down*, never "healthy": without
 * `CONTROL_DATABASE_URL` or `ANALYTICS_DATABASE_URL` the service cannot serve a
 * policy request, and without `QUEUE_DATABASE_URL` it cannot ingest a single
 * event. Reporting 200 there would hide exactly the failure this endpoint
 * exists to surface.
 *
 * The ledger is a **peer**, not one of simopt's stores. Its totals are read over
 * HTTP (`LEDGER_URL`) to compute lag; an unset or unreachable ledger reports
 * `ledger.status: "unknown"` and `lag: null` on an otherwise healthy `200`, so a
 * ledger outage never turns into a simopt container restart loop. See
 * `src/pipeline/state.ts` for the lag definition and
 * `src/ledger/client.ts` for the client contract.
 *
 * ClickHouse (`CLICKHOUSE_URL`) is probed too, and its detail is reported as
 * `clickhouse`. In `adopt-clickhouse-analytics` phase 1 the store is initialized
 * and visible but not yet on a read or write path — `db-analytics` Postgres is
 * still authoritative — so a failed ClickHouse probe is reported **without**
 * turning the service unhealthy. Phase 2 makes it a required store.
 *
 * Status contract:
 * - 200 `{ ok: true, control, analytics, queue, clickhouse?, stores, dataset,
 *   ingest, featureRows, ledger, lag }`
 * - 503 `{ ok: false, control, analytics, queue, clickhouse?, error, stores }`
 *   when one of simopt's required stores is unset or unreachable, or when the
 *   analytics reads fail after the probe passed.
 *
 * The dataset is reported as it is: an empty (never ingested) analytics store is
 * a *healthy* service with `dataset: null`, zero counters, and — once the ledger
 * is readable — a lag equal to the ledger transaction count.
 */

import type { FastifyInstance } from "fastify";
import type { AnalyticsStats, DatasetMetadata, IngestWatermark } from "../analytics/stats.js";
import { ANALYTICS_STORE_NAME } from "../analytics/stats.js";
import { describeError } from "../http/errors.js";
import type { LedgerClient } from "../ledger/client.js";
import { pipelineState, type LedgerBody } from "../pipeline/state.js";
import type { Store, StoreStatus } from "../stores.js";

/** Health-store key for `db-control`. */
export const CONTROL_STORE_NAME = "control";

/** Health-store key for `db-queue` (pg-boss transport only). */
export const QUEUE_STORE_NAME = "queue";

/** Per-store connectivity as reported at the top level of the body. */
export type StoreHealth = "up" | "down";

/** Body returned by `GET /health`. */
export interface HealthBody {
  ok: boolean;
  service: string;
  version: string;
  /** `db-control` connectivity. */
  control: StoreHealth;
  /** `db-analytics` connectivity. */
  analytics: StoreHealth;
  /** `db-queue` connectivity. */
  queue: StoreHealth;
  /** Per-store detail, in probe order: control, analytics, queue. */
  stores: StoreStatus[];
  /**
   * ClickHouse connectivity detail, present when `CLICKHOUSE_URL` is configured.
   * Advisory in this phase: it never decides the status code because no read or
   * write uses the store yet.
   */
  clickhouse?: StoreStatus;
  /** `FeatureMeta`; `null` until the first batch is applied. Present on a 200. */
  dataset?: DatasetMetadata | null;
  /** `IngestState` watermark and counters. Present on a 200. */
  ingest?: IngestWatermark;
  /** Rows in `PolicyFeatureRow`. Present on a 200. */
  featureRows?: number;
  /** Ledger totals, or the reason they are unknown. Present on a 200. */
  ledger?: LedgerBody;
  /** Undrained events; `null` when the ledger is unknown. Present on a 200. */
  lag?: number | null;
  /** Failure summary; present only on a 503. */
  error?: string;
}

export interface HealthRouteDeps {
  /** Service identity reported in every body. */
  service: string;
  version: string;
  /** The stores to probe: control, analytics, queue. */
  stores: readonly Store[];
  /**
   * Optional ClickHouse probe, registered when `CLICKHOUSE_URL` is set. It is
   * reported but does not gate the response while phase 1 keeps db-analytics
   * authoritative.
   */
  clickhouse?: Store;
  /** Analytics totals and watermark reader, used only when every probe passed. */
  stats: { read(): Promise<AnalyticsStats> };
  /** Ledger totals client; never throws and never fails the endpoint. */
  ledger: Pick<LedgerClient, "read">;
}

function storeHealth(statuses: readonly StoreStatus[], name: string): StoreHealth {
  const status = statuses.find((candidate) => candidate.name === name);
  return status?.ok === true ? "up" : "down";
}

/** Read the analytics stats without deciding the response yet. */
async function settleStats(
  stats: HealthRouteDeps["stats"],
): Promise<{ ok: true; value: AnalyticsStats } | { ok: false; error: unknown }> {
  try {
    return { ok: true, value: await stats.read() };
  } catch (error) {
    return { ok: false, error };
  }
}

/**
 * Register `GET /health`.
 *
 * Probes run in parallel and the analytics/ledger reads run in parallel with a
 * single timeout each, so a dead store costs one timeout instead of a cascade.
 */
export function registerHealthRoutes(app: FastifyInstance, deps: HealthRouteDeps): void {
  app.get("/health", async (_request, reply) => {
    // ClickHouse is probed beside the required stores but is advisory in this
    // phase: its result is reported, never added to `failed`.
    const [statuses, clickhouse] = await Promise.all([
      Promise.all(deps.stores.map((store) => store.check())),
      deps.clickhouse?.check(),
    ]);
    const clickhouseField = clickhouse === undefined ? {} : { clickhouse };
    const failed = statuses.filter((status) => !status.ok);

    if (failed.length > 0) {
      const body: HealthBody = {
        ok: false,
        service: deps.service,
        version: deps.version,
        control: storeHealth(statuses, CONTROL_STORE_NAME),
        analytics: storeHealth(statuses, ANALYTICS_STORE_NAME),
        queue: storeHealth(statuses, QUEUE_STORE_NAME),
        error: failed
          .map((status) => `${status.name} store unavailable: ${status.error ?? "unknown error"}`)
          .join("; "),
        stores: statuses,
        ...clickhouseField,
      };
      return reply.code(503).send(body);
    }

    // Both reads are bounded and independent; the ledger is a peer, so its
    // failure only blanks the ledger block and lag.
    const [stats, ledger] = await Promise.all([settleStats(deps.stats), deps.ledger.read()]);

    if (!stats.ok) {
      const body: HealthBody = {
        ok: false,
        service: deps.service,
        version: deps.version,
        control: storeHealth(statuses, CONTROL_STORE_NAME),
        analytics: "down",
        queue: storeHealth(statuses, QUEUE_STORE_NAME),
        error: `${ANALYTICS_STORE_NAME} store unavailable: ${describeError(stats.error)}`,
        stores: statuses,
        ...clickhouseField,
      };
      return reply.code(503).send(body);
    }

    const state = pipelineState(stats.value, ledger);
    const body: HealthBody = {
      ok: true,
      service: deps.service,
      version: deps.version,
      control: storeHealth(statuses, CONTROL_STORE_NAME),
      analytics: storeHealth(statuses, ANALYTICS_STORE_NAME),
      queue: storeHealth(statuses, QUEUE_STORE_NAME),
      stores: statuses,
      ...clickhouseField,
      dataset: state.dataset,
      ingest: state.ingest,
      featureRows: state.featureRows,
      ledger: state.ledger,
      lag: state.lag,
    };
    return reply.code(200).send(body);
  });
}
