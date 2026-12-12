/**
 * `POST /admin/reset` / `POST /api/data/reset` (task 4.6): back to the baseline.
 *
 * Reset is the sandbox's only way back to a known state, and it spans both
 * services. Simopt owns the analytics, control, and queue steps; the ledger owns
 * the one that writes `db-ledger`. The order is fixed and every step depends on
 * the previous one:
 *
 * 1. **Pause ingestion.** The consumer's poll loop stops, so nothing can apply an
 *    event while analytics is truncated and the queue is rewritten (see
 *    `src/admin/ingestion.ts`).
 * 2. **Purge the queues** (`db-queue`). Events published by the previous seed or
 *    feedback, or left behind by a failed drain, must not reach the truncated
 *    analytics store. Both `transaction-created` and `outcome-observed` are
 *    emptied. The ledger purges again before it republishes, so the events that
 *    survive are exactly the new stream.
 * 3. **Truncate analytics** (ClickHouse): `policy_feature_rows`,
 *    `transaction_outcomes`, `ingest_state`, and `outcome_ingest_state`, so the
 *    feature rows, the outcome replica, and both watermarks cannot survive a
 *    reseed they do not describe. The dataset metadata is derived from the rows,
 *    so it disappears with them.
 * 4. **Restore the seeded baseline** (`db-control`): delete every non-baseline
 *    version of the baseline policy (drafts and any version an activation
 *    promoted), delete the remaining drafts of any other policy, re-activate
 *    `pv_baseline`, and re-point `Policy.activeVersionId` at it. The policy row
 *    and the baseline version are kept — see `src/admin/control.ts` for why.
 * 5. **Reset the ledger** (`POST /admin/reset` at `LEDGER_URL`): truncate,
 *    deterministic reseed through the ingest path, republish one event per
 *    transaction. Simopt never writes `db-ledger`; the ledger stays its only
 *    owner, and its summary (fingerprint, counts, events published) is what the
 *    reset verifies against.
 * 6. **Drain** the republished streams synchronously (`src/admin/drain.ts`, with
 *    the consumer still paused), so the response describes a *clean analytics
 *    state* rather than a queue that is still filling. This is the documented
 *    behavior: the reset returns only when analytics holds one feature row per
 *    reseeded transaction, the replica holds one row per source outcome, and both
 *    lags are 0. It costs the seed plus a full drain — roughly 90–120 s locally
 *    for 30,010 transactions — which is why the data screen's reset control is a
 *    deliberate, blocking action.
 * 7. **Resume ingestion**, on success and on failure, so a reset can never leave
 *    the consumer switched off.
 *
 * Verification after the drain (any mismatch is a 500, not a warning): the
 * analytics row count equals the ledger's transaction count, the replica outcome
 * count equals the ledger's source outcome count, the analytics dataset
 * fingerprint equals the ledger's fingerprint, and both resulting lags are 0 (or
 * `null` only when the ledger peer could not be re-read, in which case the row
 * counts and fingerprint already proved the state). The drain's processed counts
 * are reported and logged but not asserted: they describe who applied the
 * republished events, and the reset is judged on the state it produces.
 *
 * Reset is idempotent: it empties what it rewrites, so a second call — or a call
 * after a failed one — reproduces the same baseline. There is no cross-store
 * transaction and no rollback: a failure leaves the stores partially reset, the
 * caller gets a 500 naming the step that failed, and re-running the reset is the
 * recovery path (`platform-operations`: "re-run is the recovery path"). It never
 * touches `db-ledger` directly, the old root database, or any store outside
 * control/analytics/queue/ledger.
 *
 * The whole flow assumes the deployment's single simopt is the only consumer of
 * `transaction-created`: the pause makes this process stop consuming, not some
 * other one. A second consumer would keep applying the republished stream, and
 * the post-drain verification below would surface the mismatch instead of
 * reporting a clean sandbox.
 */

import type { LedgerClient, LedgerResetSummary } from "../ledger/client.js";
import type { AnalyticsCleared, AnalyticsResetter } from "./analytics.js";
import type { ControlResetter } from "./control.js";
import type { DrainService, DrainSummary } from "./drain.js";
import {
  pauseIngestion,
  resumeIngestion,
  type IngestionControl,
  type IngestionControlLogger,
} from "./ingestion.js";
import type { QueuePurger } from "./queue.js";

/** What the reset cleared before the ledger reseeded. */
export interface ResetCleared {
  /**
   * `transaction-created` jobs the queue purge removed from `db-queue`.
   *
   * `pgboss.job` rows for the ingestion queue at purge time: work that had not
   * been consumed plus completed rows pg-boss had not archived yet. Same count
   * the ledger's own purge reports.
   */
  purgedEvents: number;
  /** `outcome-observed` jobs the queue purge removed from `db-queue`. */
  purgedOutcomeEvents: number;
  /** `policy_feature_rows` rows removed from ClickHouse (after `FINAL`). */
  featureRows: number;
  /** `transaction_outcomes` replica rows removed from ClickHouse (after `FINAL`). */
  outcomeRows: number;
  /** Transaction `processedEventCount` the truncated watermark had counted. */
  processedEvents: number;
  /** Outcome `processedEventCount` the truncated watermark had counted. */
  outcomeProcessedEvents: number;
  /** Draft `PolicyVersion` rows removed from `db-control`. */
  drafts: number;
  /**
   * Versions removed from the baseline policy: every version except the seeded
   * `pv_baseline` (drafts and any version an activation promoted).
   */
  versions: number;
  /**
   * True when the seeded baseline is active again: `pv_baseline` is `active` and
   * the policy points at it. False only when the baseline seed never ran.
   */
  baselineRestored: boolean;
}

/** `200` body of `POST /admin/reset` and `POST /api/data/reset`. */
export interface ResetSummary {
  ok: true;
  /** The queue and store state this reset removed. */
  cleared: ResetCleared;
  /** The ledger's own reset summary: seed identity, counts, and events republished. */
  ledger: LedgerResetSummary;
  /** The synchronous drain of the republished event stream. */
  drain: DrainSummary;
  /** Transaction lag after the drain: `0` when the reset restored the baseline. */
  lag: number | null;
  /** Outcome replica lag after the drain: `0` when the replica matches the source. */
  outcomeLag: number | null;
  /** Wall-clock time the whole reset took. */
  durationMs: number;
}

/** A reset step failed; the route reports it as a 500. */
export class ResetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResetError";
  }
}

/** The seam the routes depend on. */
export interface ResetService {
  reset(): Promise<ResetSummary>;
}

export interface ResetServiceDeps {
  /** The consumer whose loop is paused for the duration. */
  ingestion: IngestionControl;
  /** Purge `db-queue` (step 2). */
  queue: Pick<QueuePurger, "purge">;
  /** Truncate the ClickHouse tables (step 3). */
  analytics: Pick<AnalyticsResetter, "truncate">;
  /** Restore the seeded baseline in `db-control` (step 4). */
  control: Pick<ControlResetter, "resetControl">;
  /** The ledger's reset over HTTP; throws when the ledger refuses or is down (step 5). */
  ledger: Pick<LedgerClient, "reset">;
  /** The synchronous drain of the republished stream (step 6). */
  drain: Pick<DrainService, "drain">;
  logger?: IngestionControlLogger;
  /** Test seam: monotonic clock in milliseconds. */
  now?: () => number;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Create the reset service.
 *
 * Every dependency is injected: the route stays thin, and the unit tests assert
 * the step order, the verification, and the failure policy without a database,
 * a queue, or a ledger.
 */
export function createResetService(deps: ResetServiceDeps): ResetService {
  const now = deps.now ?? (() => Date.now());

  /** Run one step, wrapping its failure in a message that names the step. */
  async function step<T>(label: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof ResetError) {
        throw error;
      }
      throw new ResetError(`${label}: ${describeError(error)}`);
    }
  }

  return {
    async reset(): Promise<ResetSummary> {
      const startedAt = now();
      const paused = await pauseIngestion(deps.ingestion);

      try {
        deps.logger?.info(
          { paused },
          "resetting the sandbox: purge the queue, truncate analytics, restore the baseline, reseed the ledger, drain",
        );

        const purged = await step("queue purge failed", () => deps.queue.purge());
        const analytics: AnalyticsCleared = await step("analytics truncate failed", () =>
          deps.analytics.truncate(),
        );
        const control = await step("control reset failed", () => deps.control.resetControl());
        if (!control.baselineRestored) {
          // Not a failure: a control store without the seeded baseline has no
          // policy the reset could restore, and the baseline seed is the command
          // that creates it. The summary says so instead of claiming a restore.
          deps.logger?.warn(
            { policy: "pol_corp_spend" },
            "the seeded baseline policy is not in the control store; the reset cleared versions but restored no baseline",
          );
        }
        const ledger = await step("ledger reset failed", () => deps.ledger.reset());
        const drain = await step("drain failed", () => deps.drain.drain());

        // A reset is only successful when the analytics store really holds the
        // reseeded dataset. The ledger's own summary is the reference: it comes
        // from the service that committed and republished the rows.
        //
        // The checks are about the resulting *state*, not about who did the work:
        // the drain can share the queue with another consumer (a second simopt
        // process during development), so `processed` is reported and logged but
        // not asserted — a fully restored store is a successful reset regardless.
        if (drain.processed !== ledger.events.published) {
          deps.logger?.warn(
            { processed: drain.processed, published: ledger.events.published },
            "the drain did not apply every republished event itself; verifying the resulting store",
          );
        }

        if (drain.featureRows !== ledger.dataset.transactions) {
          throw new ResetError(
            `the analytics store holds ${drain.featureRows} feature rows for the ledger's ` +
              `${ledger.dataset.transactions} transactions; the analytics store is not caught up`,
          );
        }

        // The outcome replica is a second, independent derived table: after the
        // drain it must hold exactly the source rows the reseed committed. In
        // phase 2 the seeded source has no outcomes yet, so this verifies 0 = 0;
        // phase 3's seed makes it a real parity check.
        if (drain.outcomeRows !== ledger.dataset.outcomes) {
          throw new ResetError(
            `the analytics replica holds ${drain.outcomeRows} outcome rows for the ledger's ` +
              `${ledger.dataset.outcomes} source outcomes; the outcome replica is not caught up`,
          );
        }

        if (drain.fingerprint !== null && drain.fingerprint !== ledger.dataset.fingerprint) {
          throw new ResetError(
            `the analytics fingerprint ${drain.fingerprint} does not match the ledger's ` +
              `${ledger.dataset.fingerprint}; the analytics store is not the reseeded dataset`,
          );
        }

        if (drain.lag !== null && drain.lag !== 0) {
          throw new ResetError(
            `the pipeline still reports ${drain.lag} undrained event(s) after the drain`,
          );
        }

        if (drain.outcomeLag !== null && drain.outcomeLag !== 0) {
          throw new ResetError(
            `the outcome replica still reports ${drain.outcomeLag} undrained event(s) after the drain`,
          );
        }

        const summary: ResetSummary = {
          ok: true,
          cleared: {
            purgedEvents: purged.transactions,
            purgedOutcomeEvents: purged.outcomes,
            featureRows: analytics.featureRows,
            outcomeRows: analytics.outcomeRows,
            processedEvents: analytics.processedEvents,
            outcomeProcessedEvents: analytics.outcomeProcessedEvents,
            drafts: control.drafts,
            versions: control.versions,
            baselineRestored: control.baselineRestored,
          },
          ledger,
          drain,
          lag: drain.lag,
          outcomeLag: drain.outcomeLag,
          durationMs: now() - startedAt,
        };

        deps.logger?.info(
          {
            purgedEvents: summary.cleared.purgedEvents,
            purgedOutcomeEvents: summary.cleared.purgedOutcomeEvents,
            featureRows: summary.cleared.featureRows,
            outcomeRows: summary.cleared.outcomeRows,
            drafts: summary.cleared.drafts,
            versions: summary.cleared.versions,
            baselineRestored: summary.cleared.baselineRestored,
            fingerprint: summary.ledger.dataset.fingerprint,
            transactions: summary.ledger.dataset.transactions,
            outcomes: summary.ledger.dataset.outcomes,
            processed: summary.drain.processed,
            outcomeProcessed: summary.drain.outcomeProcessed,
            lag: summary.lag,
            outcomeLag: summary.outcomeLag,
            durationMs: summary.durationMs,
          },
          "sandbox reset complete",
        );

        return summary;
      } finally {
        // Success or failure, ingestion goes back on: a reset must never leave
        // the service silently not consuming.
        await resumeIngestion(deps.ingestion, paused, deps.logger);
      }
    },
  };
}
