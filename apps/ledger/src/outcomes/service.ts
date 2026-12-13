/**
 * Outcome feedback service: the commit-then-publish seam for observations.
 *
 * `append`/`appendMany` resolve only after the writer has committed the
 * observation(s). The `OutcomeObserved` v1 events are published after that
 * resolution, fire-and-forget: a publish failure is logged and counted, never
 * rethrown, so the durable source rows still answer 201 and the replica events
 * may be lost (accepted loss, no outbox, retry, or DLQ).
 *
 * Two callers share this seam:
 *
 * - `POST /transactions/:id/outcomes` appends one observation and lets the
 *   service generate its id;
 * - the deterministic seed appends a batch at a time with the ids the
 *   generator produced (`oe_<transactionId>`), so a reseed converges on
 *   identical source rows (stored ids are skipped, nothing is republished).
 *
 * The writer and the publisher are injected, so the route never sees Prisma or
 * the queue and the unit tests assert the ordering without a database.
 */

import type { OutcomePublisher, PublishResult, PublisherLogger } from "../events/publisher.js";
import type {
  AppendableOutcome,
  NewTransactionOutcome,
  ParsedOutcomeObservation,
  TransactionOutcomeRecord,
} from "./contract.js";
import type { OutcomeWriter } from "./prisma-writer.js";

/** Result of one append. A missing transaction never reaches the publisher. */
export type AppendOutcomeResult =
  | {
      status: "created";
      outcome: TransactionOutcomeRecord;
      /** What the queue accepted; for logging and tests, never part of the body. */
      published: PublishResult;
    }
  | { status: "not_found" };

/** Result of one batch append (the seed's path). */
export interface AppendOutcomesResult {
  /** Committed observations, in input order. */
  created: TransactionOutcomeRecord[];
  /** Input transaction ids that do not exist; nothing was written for them. */
  missing: string[];
  /** What the queue accepted for the committed observations. */
  published: PublishResult;
}

/** The route and the seed depend on this interface; it never sees Prisma or a queue. */
export interface OutcomeService {
  append(
    transactionId: string,
    observation: ParsedOutcomeObservation,
    /** Test/seed seam: a deterministic outcome id; defaults to a UUID. */
    options?: { id?: string },
  ): Promise<AppendOutcomeResult>;
  /**
   * Append a batch of observations with caller-supplied ids.
   *
   * Used by the deterministic seed: the id is part of the observation, so a
   * reseed reproduces the same source rows and the same replica.
   */
  appendMany(observations: readonly AppendableOutcome[]): Promise<AppendOutcomesResult>;
}

export interface OutcomeServiceOptions {
  /** Test seam: deterministic outcome ids. Defaults to `crypto.randomUUID`. */
  newOutcomeId?: () => string;
  logger?: PublisherLogger;
}

/** Create the outcome feedback service. */
export function createOutcomeService(
  writer: OutcomeWriter,
  publisher: OutcomePublisher,
  options: OutcomeServiceOptions = {},
): OutcomeService {
  const newOutcomeId = options.newOutcomeId ?? (() => globalThis.crypto.randomUUID());
  const logger = options.logger;

  /** Publish committed observations. A publisher that throws is swallowed. */
  async function publishCommitted(
    outcomes: readonly TransactionOutcomeRecord[],
  ): Promise<PublishResult> {
    if (outcomes.length === 0) {
      return { enqueued: 0, failed: 0, errors: [] };
    }

    let result: PublishResult;
    try {
      result = await publisher.publishOutcomes(outcomes);
    } catch (error) {
      result = {
        enqueued: 0,
        failed: outcomes.length,
        errors: [error instanceof Error ? error.message : String(error)],
      };
    }

    if (result.failed > 0) {
      logger?.error(
        {
          outcomes: outcomes.length,
          firstOutcomeId: outcomes[0]?.id,
          enqueued: result.enqueued,
          failed: result.failed,
          errors: result.errors,
        },
        "OutcomeObserved publish failed; the committed outcomes are retained and the events are lost",
      );
    }

    return result;
  }

  async function appendMany(
    observations: readonly AppendableOutcome[],
  ): Promise<AppendOutcomesResult> {
    const committed = await writer.appendMany(observations);
    // Commit-then-publish: the source rows are durable before this runs, and a
    // publish failure must never undo or fail the append.
    return {
      created: committed.created,
      missing: committed.missing,
      published: await publishCommitted(committed.created),
    };
  }

  return {
    async append(
      transactionId: string,
      observation: ParsedOutcomeObservation,
      appendOptions: { id?: string } = {},
    ): Promise<AppendOutcomeResult> {
      const outcome: NewTransactionOutcome = {
        id: appendOptions.id ?? newOutcomeId(),
        transactionId,
        source: observation.source,
        outcome: observation.outcome,
        riskType: observation.riskType,
        observedAt: observation.observedAt,
        amountCents: observation.amountCents,
      };

      const result = await appendMany([outcome]);
      const created = result.created[0];
      if (created === undefined) {
        return { status: "not_found" };
      }

      return { status: "created", outcome: created, published: result.published };
    },

    appendMany,
  };
}
