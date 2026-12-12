/**
 * Outcome feedback service: the commit-then-publish seam for observations.
 *
 * `append` resolves only after the writer has committed the observation. The
 * `OutcomeObserved` v1 event is published after that resolution,
 * fire-and-forget: a publish failure is logged and counted, never rethrown, so
 * the durable source row still answers 201 and the replica event may be lost
 * (accepted loss, no outbox, retry, or DLQ).
 *
 * The writer and the publisher are injected, so the route never sees Prisma or
 * the queue and the unit tests assert the ordering without a database.
 */

import type { OutcomePublisher, PublishResult, PublisherLogger } from "../events/publisher.js";
import type {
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

/** The route depends on this interface; it never sees Prisma or a queue. */
export interface OutcomeService {
  append(transactionId: string, observation: ParsedOutcomeObservation): Promise<AppendOutcomeResult>;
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

  /** Publish one committed outcome. A publisher that throws is swallowed. */
  async function publishCommitted(outcome: TransactionOutcomeRecord): Promise<PublishResult> {
    let result: PublishResult;
    try {
      result = await publisher.publishOutcomes([outcome]);
    } catch (error) {
      result = {
        enqueued: 0,
        failed: 1,
        errors: [error instanceof Error ? error.message : String(error)],
      };
    }

    if (result.failed > 0) {
      logger?.error(
        {
          outcomeId: outcome.id,
          transactionId: outcome.transactionId,
          enqueued: result.enqueued,
          failed: result.failed,
          errors: result.errors,
        },
        "OutcomeObserved publish failed; the committed outcome is retained and the event is lost",
      );
    }

    return result;
  }

  return {
    async append(
      transactionId: string,
      observation: ParsedOutcomeObservation,
    ): Promise<AppendOutcomeResult> {
      const outcome: NewTransactionOutcome = {
        id: newOutcomeId(),
        transactionId,
        source: observation.source,
        outcome: observation.outcome,
        riskType: observation.riskType,
        observedAt: observation.observedAt,
        amountCents: observation.amountCents,
      };

      const committed = await writer.append(outcome);
      if (committed === null) {
        return { status: "not_found" };
      }

      // Commit-then-publish: the source row is durable before this runs, and a
      // publish failure must never undo or fail the append.
      return { status: "created", outcome: committed, published: await publishCommitted(committed) };
    },
  };
}
