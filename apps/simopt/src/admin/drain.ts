/**
 * `POST /admin/drain` (task 4.6): process everything currently queued, now.
 *
 * Ingestion is normally asynchronous: the consumer polls in the background and
 * `/health` and `/api/data/summary` report how far behind analytics is (lag).
 * The golden path cannot poll for that — the design records "explicit drain
 * instead of polling" — so this admin operation is the deterministic readiness
 * seam: it fetches and applies every event that is queued *at the time it runs*
 * and returns when the queue is empty, with the resulting lag.
 *
 * It is not a job: there is no run id, no progress endpoint, no status URL, and
 * no cancel. The response is the outcome.
 *
 * ## One request, one loop
 *
 * The consumer's poll loop is paused for the duration (see `ingestion.ts`), so
 * the drain is the only fetcher and the `lag` it reports describes the state it
 * just produced instead of racing a batch the loop is still applying. A drain
 * that finds the loop stopped (a reset that paused first, a service without a
 * queue URL, a `pollOnce`-driven test) leaves the loop alone; a drain that
 * stopped a running loop restarts it before returning, on success and on
 * failure.
 *
 * Like the pipeline it drives, a drain assumes this service is the only consumer
 * of `transaction-created` — the deployment has exactly one simopt. A second
 * consumer sharing the queue makes the reported counts a moving target: the
 * drain can come back empty while another process still holds a batch in flight,
 * and two concurrent recomputes can interleave into a feature store that matches
 * neither. The topology forbids it, and the reset's post-drain verification would
 * report the mismatch instead of claiming a clean sandbox.
 *
 * ## Batch size
 *
 * `DRAIN_BATCH_SIZE` is **2,000** events per fetch instead of the consumer's
 * steady-state 100. The feature pipeline recomputes every computed column of the
 * feature version after each micro-batch from the rows persisted so far
 * (`src/ingest/store.ts`), so a drain of `N` events in batches of `B` costs
 * `O(N² / B)` row computations: the 30,010-event seed in 100-event batches pays
 * **301** recomputes, while 2,000-event batches pay **16**. 2,000 is also the
 * ledger seed's own publish batch, so a reset's drain consumes exactly the
 * batches the republish produced, and it is the size the parity suite measured
 * (16 × 2,000 ≈ 75 s for the whole 30k drain, against minutes at 100).
 *
 * Larger batches buy little beyond that — the upsert work is the same in total,
 * only the per-batch recompute shrinks (5,000 would be 7 recomputes) — while each
 * batch becomes one bigger Postgres transaction with a 120 s budget
 * (`BATCH_TRANSACTION_TIMEOUT_MS`) and one bigger unit of loss, so 2,000 stays
 * the documented choice.
 *
 * ## "All currently queued"
 *
 * The drain counts a fetch that returns jobs, and stops at the first fetch that
 * returns none. That is a snapshot of the queue at drain time, not a chase: a
 * producer that keeps publishing may leave work behind, and `MAX_DRAIN_FETCHES`
 * (64 × 2,000 = 128,000 events) bounds the loop so a runaway producer cannot hold
 * the request open forever. Whatever is left over shows up as lag.
 */

import type { AnalyticsStats } from "../analytics/stats.js";
import type { BatchOutcome } from "../ingest/consumer.js";
import type { LedgerClient } from "../ledger/client.js";
import { pipelineState } from "../pipeline/state.js";
import {
  pauseIngestion,
  resumeIngestion,
  type IngestionControl,
  type IngestionControlLogger,
} from "./ingestion.js";

/** Events per fetch. See the module comment for why 2,000. */
export const DRAIN_BATCH_SIZE = 2_000;

/** Upper bound on fetches one drain performs: 64 × 2,000 = 128,000 events. */
export const MAX_DRAIN_FETCHES = 64;

/** What one drain did; the `200` body of `POST /admin/drain`. */
export interface DrainSummary {
  ok: true;
  /** Transaction events applied to the analytics store by this drain. */
  processed: number;
  /** Transaction jobs fetched from the queue by this drain (processed + dropped). */
  received: number;
  /** Transaction events dropped as unknown-version or invalid; each leaves a gap. */
  dropped: number;
  /** Outcome events applied to the replica by this drain. */
  outcomeProcessed: number;
  /** Outcome jobs fetched from the queue by this drain (processed + dropped). */
  outcomeReceived: number;
  /** Outcome events dropped as unknown-version or invalid; each leaves a gap. */
  outcomeDropped: number;
  /** Non-empty micro-batches fetched; `0` when both queues were already empty. */
  batches: number;
  /** Rows in `PolicyFeatureRow` after the drain. */
  featureRows: number;
  /** Rows in the `transaction_outcomes` replica after the drain. */
  outcomeRows: number;
  /**
   * `FeatureMeta.fingerprint` after the drain: the analytics dataset identity the
   * feature pipeline recomputed from the persisted rows.
   *
   * `null` before the first batch (an empty store). For a caught-up store it
   * equals the ledger's fingerprint, which is what the reset verifies.
   */
  fingerprint: string | null;
  /** Undrained transaction events: 0 when caught up, `null` when the ledger is unknown. */
  lag: number | null;
  /** Unreplicated outcome observations: 0 when caught up, `null` when unknown. */
  outcomeLag: number | null;
  /** Wall-clock time the drain took. */
  durationMs: number;
}

/** The administrative seam `POST /admin/drain` and the reset call. */
export interface DrainService {
  drain(): Promise<DrainSummary>;
}

/** The consumer as the drain drives it: lifecycle plus one ordered batch. */
export interface DrainIngestion extends IngestionControl {
  pollOnce(batchSize?: number): Promise<BatchOutcome>;
}

export interface DrainServiceDeps {
  /** The consumer whose loop is paused, and whose `pollOnce` applies the batches. */
  ingestion: DrainIngestion;
  /** Analytics reads after the drain: rows, dataset metadata, and watermark. */
  stats: { read(): Promise<AnalyticsStats> };
  /** Ledger totals, for lag. Never throws. */
  ledger: Pick<LedgerClient, "read">;
  logger?: IngestionControlLogger;
  /** Test seam: micro-batch size; defaults to `DRAIN_BATCH_SIZE`. */
  batchSize?: number;
  /** Test seam: fetch ceiling; defaults to `MAX_DRAIN_FETCHES`. */
  maxFetches?: number;
  /** Test seam: monotonic clock in milliseconds. */
  now?: () => number;
}

/**
 * Create the drain service.
 *
 * Every dependency is injected, so the unit tests assert the pause/loop/resume
 * contract without a queue or a database.
 */
export function createDrainService(deps: DrainServiceDeps): DrainService {
  const batchSize = deps.batchSize ?? DRAIN_BATCH_SIZE;
  const maxFetches = deps.maxFetches ?? MAX_DRAIN_FETCHES;
  const now = deps.now ?? (() => Date.now());

  return {
    async drain(): Promise<DrainSummary> {
      const startedAt = now();
      const paused = await pauseIngestion(deps.ingestion);

      let processed = 0;
      let received = 0;
      let dropped = 0;
      let outcomeProcessed = 0;
      let outcomeReceived = 0;
      let outcomeDropped = 0;
      let batches = 0;

      try {
        deps.logger?.info({ batchSize, paused }, "draining the ingestion queues");

        for (let attempt = 0; attempt < maxFetches; attempt += 1) {
          const outcome = await deps.ingestion.pollOnce(batchSize);
          // Both queues are drained in the same poll; the loop only stops when a
          // poll found nothing in either of them.
          if (outcome.received === 0 && outcome.outcomeReceived === 0) {
            break;
          }
          batches += 1;
          received += outcome.received;
          processed += outcome.processed;
          dropped += outcome.dropped;
          outcomeReceived += outcome.outcomeReceived;
          outcomeProcessed += outcome.outcomeProcessed;
          outcomeDropped += outcome.outcomeDropped;
        }
      } finally {
        // A drain must never leave ingestion switched off, even when a batch
        // failed (the failed batch is terminal by contract: retryLimit 0).
        await resumeIngestion(deps.ingestion, paused, deps.logger);
      }

      // The lag report is the pipeline's own definition, read from the store the
      // drain just wrote and from the ledger peer; the analytics read is the only
      // failure here, and it fails the drain.
      const [stats, ledger] = await Promise.all([deps.stats.read(), deps.ledger.read()]);
      const state = pipelineState(stats, ledger);

      const summary: DrainSummary = {
        ok: true,
        processed,
        received,
        dropped,
        outcomeProcessed,
        outcomeReceived,
        outcomeDropped,
        batches,
        featureRows: state.featureRows,
        outcomeRows: state.outcomeRows,
        fingerprint: state.dataset?.fingerprint ?? null,
        lag: state.lag,
        outcomeLag: state.outcomeLag,
        durationMs: now() - startedAt,
      };

      deps.logger?.info(
        {
          processed: summary.processed,
          received: summary.received,
          dropped: summary.dropped,
          outcomeProcessed: summary.outcomeProcessed,
          outcomeReceived: summary.outcomeReceived,
          outcomeDropped: summary.outcomeDropped,
          batches: summary.batches,
          featureRows: summary.featureRows,
          outcomeRows: summary.outcomeRows,
          fingerprint: summary.fingerprint,
          lag: summary.lag,
          outcomeLag: summary.outcomeLag,
          durationMs: summary.durationMs,
        },
        "ingestion queues drained",
      );

      return summary;
    },
  };
}
