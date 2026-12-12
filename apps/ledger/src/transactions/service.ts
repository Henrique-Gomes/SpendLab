/**
 * Transaction intake service: the commit-then-publish seam.
 *
 * `ingest` resolves only after the writer has committed the batch. Publishing
 * happens after that resolution, fire-and-forget: one `TransactionCreated` v1
 * event per committed row, in request order. A publish failure is logged and
 * counted, never rethrown, so the committed transaction still answers 201 and
 * the loss is accepted (there is no outbox, relay, retry, or dead-letter queue).
 *
 * The writer and the publisher are injected, so the route never sees Prisma or
 * the queue and the unit tests can assert the ordering without a database.
 */

import type { PublishResult, PublisherLogger, TransactionPublisher } from "../events/publisher.js";
import type { IngestBatch, IngestTransaction } from "./contract.js";

/** Result of the atomic write. Only committed rows are returned for publishing. */
export interface TransactionWriteResult {
  /** Rows inserted by this call, in request order. */
  accepted: IngestTransaction[];
  /** Rows skipped because their id is already committed in the ledger. */
  rejected: number;
}

/**
 * Persistence seam. `write` must persist the accepted transactions and the
 * master data they reference in one database transaction, and resolve only
 * after that transaction commits.
 */
export interface TransactionWriter {
  write(batch: IngestBatch): Promise<TransactionWriteResult>;
  close(): Promise<void>;
}

/** Service result: counts for the 201 body plus the committed rows. */
export interface IngestResult {
  accepted: number;
  rejected: number;
  /**
   * Committed transactions in request order. Each entry is published as exactly
   * one `TransactionCreated` v1 event after the commit.
   */
  transactions: IngestTransaction[];
  /** What the queue accepted, for logging and tests. Never part of the body. */
  published: PublishResult;
}

/** The route depends on this interface; it never sees Prisma or a queue. */
export interface IngestService {
  ingest(batch: IngestBatch): Promise<IngestResult>;
}

/**
 * Create the ingest service.
 *
 * `publisher` is required: a wiring mistake that dropped the publisher would
 * silently stop ingestion, so there is no default no-op. `logger` only receives
 * the publish-failure summary.
 */
export function createIngestService(
  writer: TransactionWriter,
  publisher: TransactionPublisher,
  logger?: PublisherLogger,
): IngestService {
  /**
   * Publish the committed rows. Any failure, including a publisher that throws
   * despite the interface, is swallowed here: the response is already earned by
   * the commit.
   */
  async function publishCommitted(transactions: IngestTransaction[]): Promise<PublishResult> {
    if (transactions.length === 0) {
      return { enqueued: 0, failed: 0, errors: [] };
    }

    let result: PublishResult;
    try {
      result = await publisher.publish(transactions);
    } catch (error) {
      result = {
        enqueued: 0,
        failed: transactions.length,
        errors: [error instanceof Error ? error.message : String(error)],
      };
    }

    if (result.failed > 0) {
      logger?.error(
        {
          committed: transactions.length,
          enqueued: result.enqueued,
          failed: result.failed,
          errors: result.errors,
        },
        "TransactionCreated publish failed; committed transactions are retained and the events are lost",
      );
    }

    return result;
  }

  return {
    async ingest(batch: IngestBatch): Promise<IngestResult> {
      const result = await writer.write(batch);

      // Commit-then-publish seam. Enqueueing stays here and never moves into the
      // writer: the writer resolves only after the ledger transaction commits,
      // and a publish failure must never roll back or fail the request.
      const published = await publishCommitted(result.accepted);

      return {
        accepted: result.accepted.length,
        rejected: result.rejected,
        transactions: result.accepted,
        published,
      };
    },
  };
}
