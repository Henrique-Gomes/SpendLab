/**
 * Wire contract for `POST /transactions/:id/outcomes`.
 *
 * An outcome is an immutable observation about an already-committed
 * transaction, not a label column on the transaction. The ledger appends one
 * `TransactionOutcome` row per accepted observation and publishes one
 * `OutcomeObserved` v1 event after the commit. The ClickHouse replica is derived
 * from that event; labels are never read by the evaluator.
 *
 * The vocabulary is deliberately narrower than the read-time label vocabulary:
 * `assumed_clean` and `pending` are derivation states, not observations, so they
 * are not accepted here. A transaction with no observation is `unknown`/pending
 * at read time.
 *
 * Validation lives in `validate.ts`; this module only defines the shapes shared
 * by the route, the writer, the service, and the event builder.
 */

import {
  ISO_TIMESTAMP_PATTERN,
  MAX_AMOUNT_CENTS,
  MAX_ID_LENGTH,
  type ValidationIssue,
} from "../transactions/contract.js";

/** Observed classification carried by one outcome. */
export const OUTCOME_KINDS = ["bad", "clean"] as const;
export type OutcomeKind = (typeof OUTCOME_KINDS)[number];

/**
 * Observation provenance.
 *
 * `assumed_clean` and `pending` are read-time label states, not observations,
 * and are rejected by the feedback endpoint.
 */
export const OUTCOME_OBSERVATION_SOURCES = [
  "chargeback",
  "audit_finding",
  "manager_override",
] as const;
export type OutcomeObservationSource = (typeof OUTCOME_OBSERVATION_SOURCES)[number];

/** `TransactionOutcome.riskType` is a low-cardinality label, not a foreign key. */
export const MAX_RISK_TYPE_LENGTH = 100;

/** `TransactionOutcome.id` originates in the ledger and is an opaque UUID. */
export const MAX_OUTCOME_ID_LENGTH = MAX_ID_LENGTH;

/** Request body accepted by `POST /transactions/:id/outcomes`. */
export interface OutcomeObservationRequest {
  source: OutcomeObservationSource;
  outcome: OutcomeKind;
  riskType: string;
  observedAt: string;
  amountCents?: number | null;
}

/** A validated observation: every date parsed, every default applied. */
export interface ParsedOutcomeObservation {
  source: OutcomeObservationSource;
  outcome: OutcomeKind;
  riskType: string;
  observedAt: Date;
  amountCents: number | null;
}

/** A new observation before the store assigns its `createdAt`. */
export type NewTransactionOutcome = Omit<TransactionOutcomeRecord, "createdAt">;

/**
 * One observation an append can take.
 *
 * The id is part of the observation because the deterministic seed owns it
 * (`oe_<transactionId>`), which is what makes a reseed converge on identical
 * source rows (an id already stored is skipped); the feedback endpoint lets the
 * store generate a UUID instead.
 */
export type AppendableOutcome = NewTransactionOutcome;

/** The committed source row, as the service, writer, and event builder share it. */
export interface TransactionOutcomeRecord {
  id: string;
  transactionId: string;
  source: OutcomeObservationSource;
  outcome: OutcomeKind;
  riskType: string;
  observedAt: Date;
  amountCents: number | null;
  createdAt: Date;
}

/** `201` body: the appended observation, dates serialized as ISO 8601. */
export interface OutcomeResponse {
  id: string;
  transactionId: string;
  source: OutcomeObservationSource;
  outcome: OutcomeKind;
  riskType: string;
  observedAt: string;
  amountCents: number | null;
  createdAt: string;
}

/** Why an observation was rejected before it could reach the store. */
export type ParseOutcomeResult =
  | { ok: true; observation: ParsedOutcomeObservation }
  | {
      ok: false;
      code: "INVALID_OUTCOME";
      message: string;
      issues: ValidationIssue[];
    };

/** Serialize a committed row for the `201` response. */
export function toOutcomeResponse(record: TransactionOutcomeRecord): OutcomeResponse {
  return {
    id: record.id,
    transactionId: record.transactionId,
    source: record.source,
    outcome: record.outcome,
    riskType: record.riskType,
    observedAt: record.observedAt.toISOString(),
    amountCents: record.amountCents,
    createdAt: record.createdAt.toISOString(),
  };
}

/** Re-exported so the outcome modules do not each import the transaction contract. */
export { ISO_TIMESTAMP_PATTERN, MAX_AMOUNT_CENTS };
