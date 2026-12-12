/**
 * `OutcomeObserved` v1 event contract, as the simopt consumer reads it.
 *
 * The ledger publishes one event per committed `transaction_outcomes` row into
 * the `outcome-observed` pg-boss queue (`db-queue`) after the Postgres commit.
 * The Postgres source row is authoritative; this event is the replica's only
 * input, so the consumer validates every payload before it appends anything.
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
 * Two outcomes are distinguished on purpose, exactly like `TransactionCreated`:
 *
 * - `UNKNOWN_SCHEMA_VERSION` — the envelope says it is a version this consumer
 *   does not implement. The event is dropped, never reinterpreted as v1.
 * - `INVALID_EVENT` — a v1 envelope with a missing or malformed field. The event
 *   is dropped with the offending field path for the log.
 *
 * Neither outcome throws to the caller: `parseOutcomeObservedEvent` narrows
 * whatever the queue stored, so a bad outcome can never take the consumer down.
 * Dropping is the contract: there is no retry, outbox, DLQ, or backoff, and the
 * Postgres source can rebuild the replica.
 */

import {
  ID_PATTERN,
  ISO_TIMESTAMP_PATTERN,
  MAX_AMOUNT_CENTS,
  MAX_ID_LENGTH,
} from "./event.js";

/** Discriminator stored with every outcome event, next to `schemaVersion`. */
export const OUTCOME_OBSERVED_EVENT_TYPE = "OutcomeObserved";

/** pg-boss queue that carries outcome feedback events. */
export const OUTCOME_OBSERVED_QUEUE = "outcome-observed";

/** The only outcome envelope version this consumer understands. */
export const SUPPORTED_OUTCOME_SCHEMA_VERSION = 1;

/** Observed classifications the ledger accepts; the read-time label vocabulary is wider. */
export const OBSERVED_OUTCOMES = ["bad", "clean"] as const;
export type ObservedOutcome = (typeof OBSERVED_OUTCOMES)[number];

/**
 * Provenance values the feedback endpoint accepts. `assumed_clean` and
 * `pending` are read-time label states, not observations, so they are rejected.
 */
export const OBSERVED_OUTCOME_SOURCES = [
  "chargeback",
  "audit_finding",
  "manager_override",
] as const;
export type ObservedOutcomeSource = (typeof OBSERVED_OUTCOME_SOURCES)[number];

/** `transaction_outcomes.risk_type` is a low-cardinality label, not a foreign key. */
export const MAX_RISK_TYPE_LENGTH = 100;

/**
 * One validated observation, ready to become a replica row.
 *
 * `outcomeId` is the replica's logical identity: a redelivery of the same
 * observation collapses under `FINAL` instead of appending a second row.
 */
export interface OutcomeRowInput {
  outcomeId: string;
  transactionId: string;
  source: string;
  outcome: string;
  riskType: string;
  observedAt: Date;
  amountCents: number | null;
}

/** A validated `OutcomeObserved` v1 envelope. */
export interface IngestedOutcomeEvent {
  /** Unique per publication. Used for the outcome watermark, not for idempotency. */
  eventId: string;
  /** Publication time; the outcome watermark is the newest of these. */
  publishedAt: Date;
  outcome: OutcomeRowInput;
}

/** Why an outcome event was dropped. */
export type OutcomeEventParseFailureCode = "UNKNOWN_SCHEMA_VERSION" | "INVALID_EVENT";

/** Outcome of validating one queue payload. Never thrown. */
export type OutcomeEventParseResult =
  | { ok: true; event: IngestedOutcomeEvent }
  | {
      ok: false;
      code: OutcomeEventParseFailureCode;
      message: string;
      /** Dot path inside the payload, e.g. `outcome.observedAt`. */
      field?: string;
    };

interface OutcomeEventFailure {
  code: OutcomeEventParseFailureCode;
  message: string;
  field?: string;
}

/** Internal signal for "stop validating, this payload is not usable". */
class OutcomeEventValidationError extends Error {
  readonly failure: OutcomeEventFailure;

  constructor(failure: OutcomeEventFailure) {
    super(failure.message);
    this.name = "OutcomeEventValidationError";
    this.failure = failure;
  }
}

function invalid(field: string, message: string): never {
  throw new OutcomeEventValidationError({ code: "INVALID_EVENT", message, field });
}

function unsupportedVersion(schemaVersion: number): never {
  throw new OutcomeEventValidationError({
    code: "UNKNOWN_SCHEMA_VERSION",
    field: "schemaVersion",
    message: `schemaVersion ${schemaVersion} is not supported; this consumer implements ${SUPPORTED_OUTCOME_SCHEMA_VERSION}`,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRecord(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) {
    invalid(field, `${field} must be a JSON object`);
  }
  return value;
}

function readString(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string") {
    invalid(field, `${field} must be a string`);
  }
  if (value.trim().length === 0) {
    invalid(field, `${field} must not be empty`);
  }
  if (value.length > maxLength) {
    invalid(field, `${field} must be at most ${maxLength} characters`);
  }
  return value;
}

function readPatternString(
  value: unknown,
  field: string,
  pattern: RegExp,
  description: string,
  maxLength: number,
): string {
  const text = readString(value, field, maxLength);
  if (!pattern.test(text)) {
    invalid(field, `${field} must be ${description}`);
  }
  return text;
}

function readEnum<T extends string>(
  value: unknown,
  field: string,
  allowed: readonly T[],
): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    invalid(field, `${field} must be one of ${allowed.join(", ")}`);
  }
  return value as T;
}

function readTimestamp(value: unknown, field: string): Date {
  if (typeof value !== "string" || !ISO_TIMESTAMP_PATTERN.test(value)) {
    invalid(field, `${field} must be an ISO 8601 timestamp`);
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    invalid(field, `${field} must be a valid date`);
  }
  return parsed;
}

/** An absent or null optional amount is stored as null, not as an error. */
function readNullableAmount(value: unknown): number | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "number" || !Number.isInteger(value)) {
    invalid("outcome.amountCents", "outcome.amountCents must be an integer");
  }
  if (value < 1 || value > MAX_AMOUNT_CENTS) {
    invalid(
      "outcome.amountCents",
      `outcome.amountCents must be between 1 and ${MAX_AMOUNT_CENTS}`,
    );
  }
  return value;
}

function readOutcome(raw: unknown): OutcomeRowInput {
  const outcome = readRecord(raw, "outcome");
  return {
    outcomeId: readPatternString(
      outcome.id,
      "outcome.id",
      ID_PATTERN,
      "an id matching ^[A-Za-z0-9][A-Za-z0-9._:-]*$",
      MAX_ID_LENGTH,
    ),
    transactionId: readPatternString(
      outcome.transactionId,
      "outcome.transactionId",
      ID_PATTERN,
      "an id matching ^[A-Za-z0-9][A-Za-z0-9._:-]*$",
      MAX_ID_LENGTH,
    ),
    source: readEnum(outcome.source, "outcome.source", OBSERVED_OUTCOME_SOURCES),
    outcome: readEnum(outcome.outcome, "outcome.outcome", OBSERVED_OUTCOMES),
    riskType: readString(outcome.riskType, "outcome.riskType", MAX_RISK_TYPE_LENGTH),
    observedAt: readTimestamp(outcome.observedAt, "outcome.observedAt"),
    amountCents: readNullableAmount(outcome.amountCents),
  };
}

function readEvent(raw: unknown): IngestedOutcomeEvent {
  const envelope = readRecord(raw, "event");

  // The version is checked before anything else: a future envelope may have a
  // completely different shape, and guessing at it is worse than dropping it.
  const schemaVersion = envelope.schemaVersion;
  if (typeof schemaVersion !== "number" || !Number.isInteger(schemaVersion)) {
    invalid("schemaVersion", "schemaVersion must be an integer");
  }
  if (schemaVersion !== SUPPORTED_OUTCOME_SCHEMA_VERSION) {
    unsupportedVersion(schemaVersion);
  }

  if (envelope.eventType !== OUTCOME_OBSERVED_EVENT_TYPE) {
    invalid("eventType", `eventType must be "${OUTCOME_OBSERVED_EVENT_TYPE}"`);
  }

  return {
    eventId: readString(envelope.eventId, "eventId", MAX_ID_LENGTH),
    publishedAt: readTimestamp(envelope.publishedAt, "publishedAt"),
    outcome: readOutcome(envelope.outcome),
  };
}

/**
 * Validate one outcome queue payload.
 *
 * Unknown envelope fields are ignored so a v1 producer can add a field without
 * breaking this consumer. Anything that cannot become a complete replica row is
 * rejected with the field path that failed.
 */
export function parseOutcomeObservedEvent(raw: unknown): OutcomeEventParseResult {
  try {
    return { ok: true, event: readEvent(raw) };
  } catch (error) {
    if (error instanceof OutcomeEventValidationError) {
      return {
        ok: false,
        code: error.failure.code,
        message: error.failure.message,
        field: error.failure.field,
      };
    }
    throw error;
  }
}
