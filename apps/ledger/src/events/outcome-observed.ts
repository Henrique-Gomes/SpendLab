/**
 * `OutcomeObserved` v1 event contract.
 *
 * One event per committed `transaction_outcomes` row, published after the
 * Prisma commit by the outcome publisher. It is the only path by which the
 * simopt consumer learns about an observation and appends it to the ClickHouse
 * replica; the Postgres source row remains authoritative.
 *
 * ```json
 * {
 *   "eventType": "OutcomeObserved",
 *   "schemaVersion": 1,
 *   "eventId": "0f0c...",
 *   "publishedAt": "2025-01-14T10:32:00.120Z",
 *   "outcome": {
 *     "id": "8b0f...",
 *     "transactionId": "txn_000001",
 *     "source": "chargeback",
 *     "outcome": "bad",
 *     "riskType": "velocity",
 *     "observedAt": "2025-04-14T10:32:00.000Z",
 *     "amountCents": 4200
 *   }
 * }
 * ```
 *
 * The envelope is versioned so a consumer can drop an unknown version instead
 * of guessing at a payload shape. `createdAt` is deliberately absent: it is
 * ledger bookkeeping, not part of the observation. Labels travel for metrics
 * only and never enter `PolicyContext` or the evaluator.
 */

import { randomUUID } from "node:crypto";
import type { TransactionOutcomeRecord } from "../outcomes/contract.js";

/** Discriminator stored with every outcome event, next to `schemaVersion`. */
export const OUTCOME_OBSERVED_EVENT_TYPE = "OutcomeObserved";

/** Envelope version. A consumer that does not know this value drops the event. */
export const OUTCOME_OBSERVED_SCHEMA_VERSION = 1;

/** pg-boss queue that carries outcome feedback events. */
export const OUTCOME_OBSERVED_QUEUE = "outcome-observed";

/** The committed observation, as carried by a v1 event. */
export interface OutcomeObservedPayload {
  /** Outcome identity; the replica deduplicates by this id. */
  id: string;
  transactionId: string;
  source: string;
  outcome: string;
  riskType: string;
  /** ISO 8601 observation time, exactly as committed. */
  observedAt: string;
  /** Optional observed amount in cents; `null` when the observation omitted it. */
  amountCents: number | null;
}

/** The `OutcomeObserved` v1 envelope. */
export interface OutcomeObservedEventV1 {
  eventType: typeof OUTCOME_OBSERVED_EVENT_TYPE;
  schemaVersion: typeof OUTCOME_OBSERVED_SCHEMA_VERSION;
  /** Unique per publication; used for tracing, not for idempotency. */
  eventId: string;
  /** ISO 8601 publish time. */
  publishedAt: string;
  outcome: OutcomeObservedPayload;
}

/** Overrides for deterministic tests; production uses the defaults. */
export interface BuildOutcomeObservedOptions {
  /** Defaults to a random UUID. */
  eventId?: string;
  /** Defaults to the current clock; serialized with `Date#toISOString`. */
  publishedAt?: Date;
}

/** Build the v1 envelope for one committed outcome observation. */
export function buildOutcomeObservedEvent(
  outcome: TransactionOutcomeRecord,
  options: BuildOutcomeObservedOptions = {},
): OutcomeObservedEventV1 {
  return {
    eventType: OUTCOME_OBSERVED_EVENT_TYPE,
    schemaVersion: OUTCOME_OBSERVED_SCHEMA_VERSION,
    eventId: options.eventId ?? randomUUID(),
    publishedAt: (options.publishedAt ?? new Date()).toISOString(),
    outcome: {
      id: outcome.id,
      transactionId: outcome.transactionId,
      source: outcome.source,
      outcome: outcome.outcome,
      riskType: outcome.riskType,
      observedAt: outcome.observedAt.toISOString(),
      amountCents: outcome.amountCents,
    },
  };
}
