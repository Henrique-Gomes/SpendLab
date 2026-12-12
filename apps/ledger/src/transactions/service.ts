/**
 * Transaction intake service: the seam task 3.3 extends with the publisher.
 *
 * `ingest` resolves only after the writer has committed the batch. Task 3.3
 * enqueues one `TransactionCreated` v1 event per entry in `transactions` after
 * that resolution, fire-and-forget, and must not fail the request on a publish
 * error. No queue dependency exists yet: this module imports nothing from
 * pg-boss and never enqueues.
 */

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

/** Service result: counts for the 201 body plus the committed rows for 3.3. */
export interface IngestResult {
  accepted: number;
  rejected: number;
  /**
   * Committed transactions in request order. Task 3.3 publishes exactly one
   * `TransactionCreated` v1 event per entry after `ingest` resolves.
   */
  transactions: IngestTransaction[];
}

/** The route depends on this interface; it never sees Prisma or a queue. */
export interface IngestService {
  ingest(batch: IngestBatch): Promise<IngestResult>;
}

export function createIngestService(writer: TransactionWriter): IngestService {
  return {
    async ingest(batch: IngestBatch): Promise<IngestResult> {
      const result = await writer.write(batch);

      // Commit-then-publish seam (task 3.3). Do not move enqueueing into the
      // writer: a publish failure must never roll back or fail the request, and
      // the writer only resolves once the ledger transaction has committed.
      return {
        accepted: result.accepted.length,
        rejected: result.rejected,
        transactions: result.accepted,
      };
    },
  };
}
