/**
 * `TransactionCreated` v1 event contract.
 *
 * One event per committed ledger transaction, published after the Prisma
 * commit by `publisher.ts`. The envelope is versioned so the simopt consumer can
 * drop unknown versions instead of guessing at a payload shape:
 *
 * ```json
 * {
 *   "eventType": "TransactionCreated",
 *   "schemaVersion": 1,
 *   "eventId": "0f0c...",
 *   "publishedAt": "2025-01-14T10:32:00.120Z",
 *   "transaction": { ... }
 * }
 * ```
 *
 * The payload carries exactly the committed transaction: identity, occurrence
 * time, amount and currency, description, story flag, employee and department
 * identity and attributes, merchant identity, category, country and
 * approved-vendor flag, and the outcome-label and risk-engine score fields the
 * ledger already accepts. Labels travel for metrics only and never enter
 * `PolicyContext` or the evaluator.
 *
 * Derived analytics inputs (hour of day, spend aggregates, velocity/duplicate
 * counts, z-score, new-merchant and country-mismatch flags) are deliberately
 * absent: simopt computes them from its persisted feature rows.
 *
 * Timestamps are ISO 8601 strings, not `Date` objects, because the payload is
 * serialized into the queue's `jsonb` column and read back by another process.
 */

import { randomUUID } from "node:crypto";
import type {
  IngestEmployee,
  IngestMerchant,
  IngestTransaction,
  OutcomeSource,
  RiskOutcome,
} from "../transactions/contract.js";

/** Discriminator stored with every event, next to `schemaVersion`. */
export const TRANSACTION_CREATED_EVENT_TYPE = "TransactionCreated";

/** Envelope version. A consumer that does not know this value drops the event. */
export const TRANSACTION_CREATED_SCHEMA_VERSION = 1;

/** pg-boss queue that carries only ingestion events. */
export const TRANSACTION_CREATED_QUEUE = "transaction-created";

/**
 * The committed transaction, as carried by a v1 event.
 *
 * `employee` and `merchant` are the ledger master-data rows referenced by the
 * transaction: simopt needs the employee's department, seniority, and country
 * and the merchant's category, country, and approved-vendor flag to build a
 * feature row without calling back into the ledger.
 */
export interface TransactionCreatedPayload {
  id: string;
  /** ISO 8601 occurrence time, exactly as committed. */
  occurredAt: string;
  amountCents: number;
  currency: string;
  description: string;
  isStory: boolean;
  employee: IngestEmployee;
  merchant: IngestMerchant;
  riskOutcome: RiskOutcome;
  riskType: string;
  outcomeSource: OutcomeSource;
  /** ISO 8601 label maturity time; `null` while the label is unmatured. */
  labelMaturedAt: string | null;
  riskScore: number | null;
  riskEngineVersion: string | null;
  /** ISO 8601 score time; `null` when no risk-engine score was recorded. */
  riskScoreAsOf: string | null;
}

/** The `TransactionCreated` v1 envelope. */
export interface TransactionCreatedEventV1 {
  eventType: typeof TRANSACTION_CREATED_EVENT_TYPE;
  schemaVersion: typeof TRANSACTION_CREATED_SCHEMA_VERSION;
  /** Unique per publication; used for tracing, not for idempotency. */
  eventId: string;
  /** ISO 8601 publish time. */
  publishedAt: string;
  transaction: TransactionCreatedPayload;
}

/** Overrides for deterministic tests; production uses the defaults. */
export interface BuildTransactionCreatedOptions {
  /** Defaults to a random UUID. */
  eventId?: string;
  /** Defaults to the current clock; serialized with `Date#toISOString`. */
  publishedAt?: Date;
}

function toIsoString(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}

/**
 * Build the v1 envelope for one committed transaction.
 *
 * The input is not mutated and its `Date` fields are copied into ISO strings, so
 * a caller can serialize the result without a custom replacer.
 */
export function buildTransactionCreatedEvent(
  transaction: IngestTransaction,
  options: BuildTransactionCreatedOptions = {},
): TransactionCreatedEventV1 {
  return {
    eventType: TRANSACTION_CREATED_EVENT_TYPE,
    schemaVersion: TRANSACTION_CREATED_SCHEMA_VERSION,
    eventId: options.eventId ?? randomUUID(),
    publishedAt: (options.publishedAt ?? new Date()).toISOString(),
    transaction: {
      id: transaction.id,
      occurredAt: transaction.occurredAt.toISOString(),
      amountCents: transaction.amountCents,
      currency: transaction.currency,
      description: transaction.description,
      isStory: transaction.isStory,
      employee: { ...transaction.employee },
      merchant: { ...transaction.merchant },
      riskOutcome: transaction.riskOutcome,
      riskType: transaction.riskType,
      outcomeSource: transaction.outcomeSource,
      labelMaturedAt: toIsoString(transaction.labelMaturedAt),
      riskScore: transaction.riskScore,
      riskEngineVersion: transaction.riskEngineVersion,
      riskScoreAsOf: toIsoString(transaction.riskScoreAsOf),
    },
  };
}
