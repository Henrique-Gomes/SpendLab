/**
 * `GET /api/data/summary` (task 4.5).
 *
 * The data screen's read model, served by simopt at the path the web app already
 * calls (the Next rewrites of task 5.1 forward `/api/*` here). It reports the
 * sandbox as the live tables see it:
 *
 * - `transactions`: the analytics count, total amount, occurrence window, and
 *   story count, read from `PolicyFeatureRow`;
 * - `featureRows`: the same count by its explicit name (one live row per
 *   delivered transaction);
 * - `dataset`: the `FeatureMeta` row, or `null` when nothing has been ingested;
 * - `ingest`: the `IngestState` watermark, the processed event count, and the
 *   last event id;
 * - `ledger`: the ledger's totals over HTTP, or `status: "unknown"` with the
 *   reason when the ledger service cannot be read;
 * - `lag`: undrained events (see `src/pipeline/state.ts`), or `null` when the
 *   ledger is unknown.
 *
 * `policy` is the placeholder for the active policy block: it is added with the
 * policy API in task 4.7 and is deliberately `null` rather than omitted, so the
 * consumer (the data page) can already read one stable shape.
 *
 * Status contract:
 * - 200 with the summary, including an empty sandbox and an unknown ledger;
 * - 503 `{ error: { code: "STORE_UNAVAILABLE" } }` when the analytics store
 *   cannot be read — the summary is *derived from analytics*, so there is
 *   nothing honest to report without it;
 * - 500 `{ error: { code: "SUMMARY_FAILED" } }` for an unexpected failure.
 */

import type { FastifyInstance } from "fastify";
import {
  ANALYTICS_STORE_NAME,
  type AnalyticsStats,
  type AnalyticsTotals,
  type DatasetMetadata,
  type IngestWatermark,
} from "../analytics/stats.js";
import { describeError, errorBody, STORE_UNAVAILABLE, SUMMARY_FAILED } from "../http/errors.js";
import type { LedgerClient, LedgerRead } from "../ledger/client.js";
import { pipelineState, type LedgerBody } from "../pipeline/state.js";

/** The route the web data screen calls. */
export const DATA_SUMMARY_PATH = "/api/data/summary";

/** Body returned by `GET /api/data/summary`. */
export interface DataSummaryBody {
  /** `FeatureMeta`; `null` when nothing has been ingested. */
  dataset: DatasetMetadata | null;
  /** Active policy block; always `null` until task 4.7 adds the control-plane read. */
  policy: null;
  /** Analytics transaction totals: count, amount, occurrence window, stories. */
  transactions: AnalyticsTotals;
  /** Rows in `PolicyFeatureRow`; equals `transactions.count` by construction. */
  featureRows: number;
  /** `IngestState`: watermark, processed event count, last event id. */
  ingest: IngestWatermark;
  /** Ledger totals, or the reason they are unknown. */
  ledger: LedgerBody;
  /** Undrained events; `null` when the ledger is unknown. */
  lag: number | null;
}

export interface DataRouteDeps {
  /** Analytics totals and watermark reader. */
  stats: { read(): Promise<AnalyticsStats> };
  /** Ledger totals client; never throws and never fails the endpoint. */
  ledger: Pick<LedgerClient, "read">;
}

/** Assemble the response body from the two reads. */
export function dataSummaryBody(stats: AnalyticsStats, ledger: LedgerRead): DataSummaryBody {
  const state = pipelineState(stats, ledger);
  return {
    dataset: state.dataset,
    policy: null,
    transactions: state.transactions,
    featureRows: state.featureRows,
    ingest: state.ingest,
    ledger: state.ledger,
    lag: state.lag,
  };
}

/** Register the data summary route. */
export function registerDataRoutes(app: FastifyInstance, deps: DataRouteDeps): void {
  app.get(DATA_SUMMARY_PATH, async (request, reply) => {
    let stats: AnalyticsStats;
    try {
      stats = await deps.stats.read();
    } catch (error) {
      request.log.error({ err: error }, "data summary could not read the analytics store");
      return reply
        .code(503)
        .send(
          errorBody(
            STORE_UNAVAILABLE,
            `${ANALYTICS_STORE_NAME} store unavailable: ${describeError(error)}`,
          ),
        );
    }

    try {
      const ledger = await deps.ledger.read();
      return reply.code(200).send(dataSummaryBody(stats, ledger));
    } catch (error) {
      // The ledger client resolves to `unknown` instead of throwing, so this is
      // an unexpected failure in body assembly, not a store outage.
      request.log.error({ err: error }, "data summary failed");
      return reply.code(500).send(errorBody(SUMMARY_FAILED, describeError(error)));
    }
  });
}
