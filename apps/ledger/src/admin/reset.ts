/**
 * `POST /admin/reset` service: put the ledger back at the seeded baseline.
 *
 * Fixed order, one step after another, because every step depends on the
 * previous one:
 *
 * 1. **truncate** every ledger table, outcome observations included (children
 *    first, no `CASCADE`);
 * 2. **purge** the `transaction-created` and `outcome-observed` queues, so the
 *    queues hold exactly the events this reset publishes;
 * 3. **reseed** through the deterministic seed loader, which commits every row
 *    through the same validator and atomic writer `POST /transactions` uses,
 *    appends the deterministic observations through the feedback path, and
 *    publishes one `TransactionCreated` and one `OutcomeObserved` event per
 *    committed row;
 * 4. **read back** the ledger totals and assert they match what the loader
 *    reported (transaction count and fingerprint, observation count), so a
 *    silent write difference fails the reset instead of leaving a half-restored
 *    sandbox.
 *
 * Reset is idempotent: it starts by emptying what it is about to rewrite, so a
 * second call — or a call after a failed one — reproduces the same ledger and the
 * same event stream. The ledger and the queue are the only stores it touches.
 *
 * Failure policy: any step that fails, a seed that had to reject duplicates
 * (the truncate did not empty the ledger), or events that could not be published
 * (the queue does not hold the reseeded stream) raises `ResetError`, which the
 * route reports as a 500. Re-running the reset is the recovery path; there is no
 * cross-store rollback and no retry machinery.
 */

import type { LedgerStore } from "../ledger-store.js";
import type { SeedLedgerResult, SeedLogger } from "../seed/seed.js";
import type { QueuePurger } from "./queue.js";

/** Ledger state after a successful reset. */
export interface ResetDatasetSummary {
  /** Deterministic seed identity (`1337`). */
  seed: number;
  /** Feature version the seeded rows carry (`features-v1`). */
  featureVersion: string;
  /** Ledger fingerprint computed from the committed rows. */
  fingerprint: string;
  transactions: number;
  /** Append-only outcome observations restored with the dataset. */
  outcomes: number;
  employees: number;
  merchants: number;
  departments: number;
  totalAmountCents: number;
  /** ISO 8601 seed time written to `LedgerMeta`. */
  seededAt: string | null;
  /** ISO 8601 last transaction occurrence time. */
  lastTransactionAt: string | null;
}

/** Queue state after a successful reset. */
export interface ResetEventSummary {
  /** `TransactionCreated` events the queue held before the purge. */
  purged: number;
  /** `OutcomeObserved` events the queue held before the purge. */
  outcomesPurged: number;
  /** `TransactionCreated` events the reseed enqueued. */
  published: number;
  /** Events the reseed could not enqueue. A reset with a non-zero value fails. */
  failed: number;
  /** `OutcomeObserved` events the reseed enqueued, one per source outcome. */
  outcomesPublished: number;
  /** Outcome events the reseed could not enqueue. A reset with a non-zero value fails. */
  outcomesFailed: number;
}

/** `200` body of `POST /admin/reset`. */
export interface ResetSummary {
  ok: true;
  dataset: ResetDatasetSummary;
  events: ResetEventSummary;
  /** Wall-clock time the reset took. */
  durationMs: number;
}

/** A reset step failed; the route reports it as a 500. */
export class ResetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResetError";
  }
}

/** The route depends on this interface; it never sees Prisma or the queue. */
export interface ResetService {
  reset(): Promise<ResetSummary>;
}

export interface ResetDeps {
  /** Ledger maintenance: truncate, then read the totals back. */
  ledger: Pick<LedgerStore, "truncate" | "totals">;
  /** Queue purge, run between the truncate and the reseed. */
  queue: Pick<QueuePurger, "purge">;
  /** The deterministic seed loader, wired to the real ingest service. */
  seed: () => Promise<SeedLedgerResult>;
  logger?: SeedLogger;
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
 * the step order and the failure policy without a database or a queue.
 */
export function createResetService(deps: ResetDeps): ResetService {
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
      deps.logger?.info({}, "resetting the ledger: truncate, purge the queue, reseed");

      await step("ledger truncate failed", () => deps.ledger.truncate());
      const purged = await step("queue purge failed", () => deps.queue.purge());
      const seeded = await step("deterministic seed failed", () => deps.seed());

      if (seeded.rejected > 0) {
        throw new ResetError(
          `the ledger still held ${seeded.rejected} transaction(s) after the truncate; ` +
            "the reset did not start from an empty ledger and did not reseed it",
        );
      }

      if (seeded.eventsFailed > 0) {
        throw new ResetError(
          `${seeded.eventsFailed} of ${seeded.accepted} TransactionCreated ` +
            "event(s) could not be published; the queue does not hold the reseeded stream",
        );
      }

      if (seeded.outcomeEventsFailed > 0) {
        throw new ResetError(
          `${seeded.outcomeEventsFailed} of ${seeded.outcomes} OutcomeObserved ` +
            "event(s) could not be published; the queue does not hold the reseeded outcome stream",
        );
      }

      const totals = await step("ledger totals failed", () => deps.ledger.totals());

      if (totals.transactions !== seeded.transactions || totals.fingerprint !== seeded.fingerprint) {
        throw new ResetError(
          `the reseeded ledger does not match the loader: ` +
            `ledger rows=${totals.transactions} fingerprint=${totals.fingerprint ?? "null"}, ` +
            `loader rows=${seeded.transactions} fingerprint=${seeded.fingerprint}`,
        );
      }

      if (totals.outcomes !== seeded.outcomes) {
        throw new ResetError(
          `the reseeded ledger holds ${totals.outcomes} outcome observation(s); the loader ` +
            `reported ${seeded.outcomes}; the source outcome stream was not restored`,
        );
      }

      const summary: ResetSummary = {
        ok: true,
        dataset: {
          seed: totals.seed ?? seeded.seed,
          featureVersion: totals.featureVersion ?? seeded.featureVersion,
          fingerprint: seeded.fingerprint,
          transactions: totals.transactions,
          outcomes: totals.outcomes,
          employees: totals.employees,
          merchants: totals.merchants,
          departments: totals.departments,
          totalAmountCents: totals.totalAmountCents,
          seededAt: totals.seededAt?.toISOString() ?? null,
          lastTransactionAt: totals.lastTransactionAt?.toISOString() ?? null,
        },
        events: {
          purged: purged.transactions,
          outcomesPurged: purged.outcomes,
          published: seeded.eventsPublished,
          failed: seeded.eventsFailed,
          outcomesPublished: seeded.outcomeEventsPublished,
          outcomesFailed: seeded.outcomeEventsFailed,
        },
        durationMs: now() - startedAt,
      };

      deps.logger?.info(
        {
          transactions: summary.dataset.transactions,
          outcomes: summary.dataset.outcomes,
          fingerprint: summary.dataset.fingerprint,
          eventsPurged: summary.events.purged,
          outcomesPurged: summary.events.outcomesPurged,
          eventsPublished: summary.events.published,
          outcomeEventsPublished: summary.events.outcomesPublished,
          durationMs: summary.durationMs,
        },
        "ledger reset complete",
      );

      return summary;
    },
  };
}
