/**
 * `GET /api/data/summary` (task 4.5, policy block in 4.7, dataset extras in 5.2a).
 *
 * The data screen's read model, served by simopt at the path the web app already
 * calls (the Next rewrites of task 5.1 forward `/api/*` here). The dashboard reads
 * the same body: after the split the web app has no database of its own, so one
 * dataset read model serves both screens. It reports the sandbox as the live
 * tables see it:
 *
 * - `transactions`: the analytics count, total amount, occurrence window, and
 *   story count, read from `PolicyFeatureRow`;
 * - `featureRows`: the same count by its explicit name (one live row per
 *   delivered transaction);
 * - `dataset`: the `FeatureMeta` row, or `null` when nothing has been ingested;
 * - `labels`: the label coverage at the dataset label date (task 5.2a) — the
 *   pre-split `loadDatasetMetadata` numbers, computed from the stored label
 *   fields with the 90-day maturity rule, or `null` before the first batch;
 * - `stories`: up to seven newest story transactions with their stored label
 *   view (task 5.2a) — the dashboard's "policy cases" table;
 * - `policy`: the control store's first policy by `createdAt` — the pre-split
 *   summary's query — with its active version's stored metrics and config hash,
 *   or `null` when no policy exists;
 * - `outcomeRows`: the `transaction_outcomes` replica count after `FINAL`;
 * - `ingest`: the transaction `IngestState` watermark, the processed event count,
 *   and the last event id;
 * - `outcomeIngest`: the independent outcome watermark, processed count, and last
 *   event id;
 * - `ledger`: the ledger's totals over HTTP (transactions and source outcomes),
 *   or `status: "unknown"` with the reason when the ledger service cannot be
 *   read;
 * - `lag`: undrained transaction events and undrained outcome observations (see
 *   `src/pipeline/state.ts`), or `null` when the ledger is unknown.
 *
 * Status contract:
 * - 200 with the summary, including an empty sandbox and an unknown ledger;
 * - 503 `{ error: { code: "STORE_UNAVAILABLE" } }` when the analytics store
 *   cannot be read — the summary is *derived from analytics*, so there is
 *   nothing honest to report without it, and the label coverage/story sample are
 *   part of that read — or when the control store cannot be read for the policy
 *   block;
 * - 500 `{ error: { code: "SUMMARY_FAILED" } }` for an unexpected failure.
 */

import type { FastifyInstance } from "fastify";
import {
  ANALYTICS_STORE_NAME,
  type AnalyticsStats,
  type AnalyticsStatsStore,
  type AnalyticsTotals,
  type DatasetExtras,
  type DatasetMetadata,
  type IngestWatermark,
  type LabelCoverage,
  type StoryRow,
} from "../analytics/stats.js";
import { describeError, errorBody, STORE_UNAVAILABLE, SUMMARY_FAILED } from "../http/errors.js";
import type { LedgerClient, LedgerRead } from "../ledger/client.js";
import { pipelineState, type LedgerBody } from "../pipeline/state.js";
import type { ActivePolicySummary } from "../policies/types.js";

/** The route the web data screen calls. */
export const DATA_SUMMARY_PATH = "/api/data/summary";

/** Body returned by `GET /api/data/summary`. */
export interface DataSummaryBody {
  /** `FeatureMeta`; `null` when nothing has been ingested. */
  dataset: DatasetMetadata | null;
  /** Label coverage at the dataset label date; `null` before the first batch. */
  labels: LabelCoverage | null;
  /** Up to seven newest story transactions with their stored label view. */
  stories: StoryRow[];
  /** Active policy block; `null` when the control store holds no policy. */
  policy: ActivePolicySummary | null;
  /** Analytics transaction totals: count, amount, occurrence window, stories. */
  transactions: AnalyticsTotals;
  /** Rows in `PolicyFeatureRow`; equals `transactions.count` by construction. */
  featureRows: number;
  /** Rows in the `transaction_outcomes` replica after `FINAL`. */
  outcomeRows: number;
  /** Transaction `IngestState`: watermark, processed event count, last event id. */
  ingest: IngestWatermark;
  /** Outcome ingest state: watermark, processed event count, last event id. */
  outcomeIngest: IngestWatermark;
  /** Ledger totals, or the reason they are unknown. */
  ledger: LedgerBody;
  /** Undrained transaction events; `null` when the ledger is unknown. */
  lag: number | null;
  /** Unreplicated outcome observations; `null` when the ledger is unknown. */
  outcomeLag: number | null;
}

/** The control-plane read the summary needs. */
export interface ActivePolicyReader {
  activeSummary(): Promise<ActivePolicySummary | null>;
}

export interface DataRouteDeps {
  /** Analytics totals, watermark, label coverage, and story sample reader. */
  stats: Pick<AnalyticsStatsStore, "read" | "readExtras">;
  /** Ledger totals client; never throws and never fails the endpoint. */
  ledger: Pick<LedgerClient, "read">;
  /** Active policy read from `db-control` (task 4.7). */
  policies: ActivePolicyReader;
}

/** Assemble the response body from the analytics reads, the ledger read, and the policy read. */
export function dataSummaryBody(
  stats: AnalyticsStats,
  extras: DatasetExtras,
  ledger: LedgerRead,
  policy: ActivePolicySummary | null,
): DataSummaryBody {
  const state = pipelineState(stats, ledger);
  return {
    dataset: state.dataset,
    labels: extras.labels,
    stories: extras.stories,
    policy,
    transactions: state.transactions,
    featureRows: state.featureRows,
    outcomeRows: state.outcomeRows,
    ingest: state.ingest,
    outcomeIngest: state.outcomeIngest,
    ledger: state.ledger,
    lag: state.lag,
    outcomeLag: state.outcomeLag,
  };
}

/** Register the data summary route. */
export function registerDataRoutes(app: FastifyInstance, deps: DataRouteDeps): void {
  app.get(DATA_SUMMARY_PATH, async (request, reply) => {
    let stats: AnalyticsStats;
    let extras: DatasetExtras;
    try {
      // One store, two independent reads: the pipeline state and the dataset
      // extras the screens render next to it.
      [stats, extras] = await Promise.all([deps.stats.read(), deps.stats.readExtras()]);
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

    let policy: ActivePolicySummary | null;
    try {
      policy = await deps.policies.activeSummary();
    } catch (error) {
      request.log.error({ err: error }, "data summary could not read the control store");
      return reply
        .code(503)
        .send(
          errorBody(STORE_UNAVAILABLE, `control store unavailable: ${describeError(error)}`),
        );
    }

    try {
      const ledger = await deps.ledger.read();
      return reply.code(200).send(dataSummaryBody(stats, extras, ledger, policy));
    } catch (error) {
      // The ledger client resolves to `unknown` instead of throwing, so this is
      // an unexpected failure in body assembly, not a store outage.
      request.log.error({ err: error }, "data summary failed");
      return reply.code(500).send(errorBody(SUMMARY_FAILED, describeError(error)));
    }
  });
}
