/**
 * `TransactionCreated` v1 event contract, as the simopt consumer reads it.
 *
 * The ledger publishes one event per committed transaction into the
 * `transaction-created` pg-boss queue (`db-queue`). The consumer validates every
 * job payload before it touches the analytics store, because the queue is a
 * process boundary: a payload can be truncated, hand-written, or produced by a
 * newer ledger that this consumer does not understand.
 *
 * Two outcomes are distinguished on purpose:
 *
 * - `UNKNOWN_SCHEMA_VERSION` — the envelope says it is a version this consumer
 *   does not implement. The event is dropped, never reinterpreted as v1.
 * - `INVALID_EVENT` — a v1 envelope with a missing or malformed field. The
 *   event is dropped with the offending field path for the log.
 *
 * Neither outcome throws to the caller: `parseTransactionCreatedEvent` narrows
 * whatever the queue stored, so a bad event can never take the consumer down.
 *
 * The payload carries the committed transaction only. Derived analytics inputs
 * (hour of day, spend aggregates, velocity/duplicate counts, z-score,
 * new-merchant and country-mismatch flags) are computed by simopt from its
 * persisted feature rows in task 4.4, not sent by the ledger. The label fields
 * (`riskOutcome`, `riskType`, `outcomeSource`, `labelMaturedAt`) and the
 * risk-engine fields travel in the payload and are persisted for metrics only:
 * they never enter `PolicyContext` or the evaluator.
 */

/** Discriminator stored with every event, next to `schemaVersion`. */
export const TRANSACTION_CREATED_EVENT_TYPE = "TransactionCreated";

/** pg-boss queue that carries only ingestion events. */
export const TRANSACTION_CREATED_QUEUE = "transaction-created";

/** The only envelope version this consumer understands. */
export const SUPPORTED_SCHEMA_VERSION = 1;

/** ISO 8601 timestamp with an explicit offset, e.g. `2025-01-14T10:32:00.000Z`. */
export const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

/** Transaction, employee, merchant, and department ids. */
export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

/** ISO 3166-1 alpha-2, uppercase (`US`, `GB`, ...). */
export const COUNTRY_PATTERN = /^[A-Z]{2}$/;

/** ISO 4217, uppercase (`USD`, `EUR`, ...). */
export const CURRENCY_PATTERN = /^[A-Z]{3}$/;

/** `PolicyFeatureRow.amountCents` is a 32-bit signed integer in Postgres. */
export const MAX_AMOUNT_CENTS = 2_147_483_647;

export const MAX_ID_LENGTH = 128;
export const MAX_DESCRIPTION_LENGTH = 500;
export const MAX_NAME_LENGTH = 200;
export const MAX_LABEL_FIELD_LENGTH = 100;

/** Risk-engine score range carried by the payload (report-only). */
export const MAX_RISK_SCORE = 100;

export const DEFAULT_CURRENCY = "USD";
export const DEFAULT_RISK_OUTCOME = "unknown";
export const DEFAULT_RISK_TYPE = "none";
export const DEFAULT_OUTCOME_SOURCE = "pending";

/** Outcome-label vocabulary. Labels never enter policy context. */
export const RISK_OUTCOMES = ["unknown", "bad", "clean"] as const;
export type RiskOutcome = (typeof RISK_OUTCOMES)[number];

export const OUTCOME_SOURCES = [
  "chargeback",
  "audit_finding",
  "manager_override",
  "assumed_clean",
  "pending",
] as const;
export type OutcomeSource = (typeof OUTCOME_SOURCES)[number];

/** Employee and department attributes denormalized into the payload. */
export interface IngestedEmployee {
  id: string;
  name: string;
  departmentId: string;
  departmentName: string;
  seniority: string;
  country: string;
}

/** Merchant attributes denormalized into the payload. */
export interface IngestedMerchant {
  id: string;
  name: string;
  category: string;
  country: string;
  approvedVendor: boolean;
}

/** A validated transaction: every default applied, every timestamp parsed. */
export interface IngestedTransaction {
  id: string;
  occurredAt: Date;
  amountCents: number;
  currency: string;
  description: string;
  isStory: boolean;
  employee: IngestedEmployee;
  merchant: IngestedMerchant;
  riskOutcome: RiskOutcome;
  riskType: string;
  outcomeSource: OutcomeSource;
  labelMaturedAt: Date | null;
  riskScore: number | null;
  riskEngineVersion: string | null;
  riskScoreAsOf: Date | null;
}

/** A validated `TransactionCreated` v1 envelope. */
export interface IngestedEvent {
  /** Unique per publication. Used for the ingest watermark, not for idempotency. */
  eventId: string;
  /** Publication time; the ingest watermark is the newest of these. */
  publishedAt: Date;
  transaction: IngestedTransaction;
}

/** Why an event was dropped. */
export type EventParseFailureCode = "UNKNOWN_SCHEMA_VERSION" | "INVALID_EVENT";

/** Outcome of validating one queue payload. Never thrown. */
export type EventParseResult =
  | { ok: true; event: IngestedEvent }
  | {
      ok: false;
      code: EventParseFailureCode;
      message: string;
      /** Dot path inside the payload, e.g. `transaction.employee.country`. */
      field?: string;
    };

interface EventFailure {
  code: EventParseFailureCode;
  message: string;
  field?: string;
}

/** Internal signal for "stop validating, this payload is not usable". */
class EventValidationError extends Error {
  readonly failure: EventFailure;

  constructor(failure: EventFailure) {
    super(failure.message);
    this.name = "EventValidationError";
    this.failure = failure;
  }
}

function invalid(field: string, message: string): never {
  throw new EventValidationError({ code: "INVALID_EVENT", message, field });
}

function unsupportedVersion(schemaVersion: number): never {
  throw new EventValidationError({
    code: "UNKNOWN_SCHEMA_VERSION",
    field: "schemaVersion",
    message: `schemaVersion ${schemaVersion} is not supported; this consumer implements ${SUPPORTED_SCHEMA_VERSION}`,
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

/** A non-empty string. Values are copied verbatim, never trimmed or re-cased. */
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

function readInteger(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    invalid(field, `${field} must be an integer`);
  }
  if (value < min || value > max) {
    invalid(field, `${field} must be between ${min} and ${max}`);
  }
  return value;
}

function readBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    invalid(field, `${field} must be a boolean`);
  }
  return value;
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

/** An absent or null optional timestamp is stored as null, not as an error. */
function readNullableTimestamp(value: unknown, field: string): Date | null {
  if (value === undefined || value === null) {
    return null;
  }
  return readTimestamp(value, field);
}

/** An absent or null optional string is stored as null, not as an error. */
function readNullableString(value: unknown, field: string, maxLength: number): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  return readString(value, field, maxLength);
}

/** An absent enum field falls back to its documented default. */
function readEnum<T extends string>(
  value: unknown,
  field: string,
  allowed: readonly T[],
  fallback: T,
): T {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    invalid(field, `${field} must be one of ${allowed.join(", ")}`);
  }
  return value as T;
}

function readEmployee(raw: unknown): IngestedEmployee {
  const employee = readRecord(raw, "transaction.employee");
  return {
    id: readPatternString(
      employee.id,
      "transaction.employee.id",
      ID_PATTERN,
      "an id matching ^[A-Za-z0-9][A-Za-z0-9._:-]*$",
      MAX_ID_LENGTH,
    ),
    name: readString(employee.name, "transaction.employee.name", MAX_NAME_LENGTH),
    departmentId: readPatternString(
      employee.departmentId,
      "transaction.employee.departmentId",
      ID_PATTERN,
      "an id matching ^[A-Za-z0-9][A-Za-z0-9._:-]*$",
      MAX_ID_LENGTH,
    ),
    departmentName: readString(
      employee.departmentName,
      "transaction.employee.departmentName",
      MAX_NAME_LENGTH,
    ),
    seniority: readString(employee.seniority, "transaction.employee.seniority", MAX_LABEL_FIELD_LENGTH),
    country: readPatternString(
      employee.country,
      "transaction.employee.country",
      COUNTRY_PATTERN,
      "a two-letter uppercase ISO 3166-1 code",
      2,
    ),
  };
}

function readMerchant(raw: unknown): IngestedMerchant {
  const merchant = readRecord(raw, "transaction.merchant");
  return {
    id: readPatternString(
      merchant.id,
      "transaction.merchant.id",
      ID_PATTERN,
      "an id matching ^[A-Za-z0-9][A-Za-z0-9._:-]*$",
      MAX_ID_LENGTH,
    ),
    name: readString(merchant.name, "transaction.merchant.name", MAX_NAME_LENGTH),
    category: readString(
      merchant.category,
      "transaction.merchant.category",
      MAX_LABEL_FIELD_LENGTH,
    ),
    country: readPatternString(
      merchant.country,
      "transaction.merchant.country",
      COUNTRY_PATTERN,
      "a two-letter uppercase ISO 3166-1 code",
      2,
    ),
    approvedVendor:
      merchant.approvedVendor === undefined
        ? false
        : readBoolean(merchant.approvedVendor, "transaction.merchant.approvedVendor"),
  };
}

function readTransaction(raw: unknown): IngestedTransaction {
  const transaction = readRecord(raw, "transaction");
  return {
    id: readPatternString(
      transaction.id,
      "transaction.id",
      ID_PATTERN,
      "an id matching ^[A-Za-z0-9][A-Za-z0-9._:-]*$",
      MAX_ID_LENGTH,
    ),
    occurredAt: readTimestamp(transaction.occurredAt, "transaction.occurredAt"),
    amountCents: readInteger(
      transaction.amountCents,
      "transaction.amountCents",
      1,
      MAX_AMOUNT_CENTS,
    ),
    currency:
      transaction.currency === undefined
        ? DEFAULT_CURRENCY
        : readPatternString(
            transaction.currency,
            "transaction.currency",
            CURRENCY_PATTERN,
            "a three-letter uppercase ISO 4217 code",
            3,
          ),
    description: readString(
      transaction.description,
      "transaction.description",
      MAX_DESCRIPTION_LENGTH,
    ),
    isStory:
      transaction.isStory === undefined
        ? false
        : readBoolean(transaction.isStory, "transaction.isStory"),
    employee: readEmployee(transaction.employee),
    merchant: readMerchant(transaction.merchant),
    riskOutcome: readEnum(
      transaction.riskOutcome,
      "transaction.riskOutcome",
      RISK_OUTCOMES,
      DEFAULT_RISK_OUTCOME,
    ),
    riskType:
      transaction.riskType === undefined
        ? DEFAULT_RISK_TYPE
        : readString(transaction.riskType, "transaction.riskType", MAX_LABEL_FIELD_LENGTH),
    outcomeSource: readEnum(
      transaction.outcomeSource,
      "transaction.outcomeSource",
      OUTCOME_SOURCES,
      DEFAULT_OUTCOME_SOURCE,
    ),
    labelMaturedAt: readNullableTimestamp(
      transaction.labelMaturedAt,
      "transaction.labelMaturedAt",
    ),
    riskScore:
      transaction.riskScore === undefined || transaction.riskScore === null
        ? null
        : readInteger(transaction.riskScore, "transaction.riskScore", 0, MAX_RISK_SCORE),
    riskEngineVersion: readNullableString(
      transaction.riskEngineVersion,
      "transaction.riskEngineVersion",
      MAX_LABEL_FIELD_LENGTH,
    ),
    riskScoreAsOf: readNullableTimestamp(transaction.riskScoreAsOf, "transaction.riskScoreAsOf"),
  };
}

function readEvent(raw: unknown): IngestedEvent {
  const envelope = readRecord(raw, "event");

  // The version is checked before anything else: a future envelope may have a
  // completely different shape, and guessing at it is worse than dropping it.
  const schemaVersion = envelope.schemaVersion;
  if (typeof schemaVersion !== "number" || !Number.isInteger(schemaVersion)) {
    invalid("schemaVersion", "schemaVersion must be an integer");
  }
  if (schemaVersion !== SUPPORTED_SCHEMA_VERSION) {
    unsupportedVersion(schemaVersion);
  }

  if (envelope.eventType !== TRANSACTION_CREATED_EVENT_TYPE) {
    invalid("eventType", `eventType must be "${TRANSACTION_CREATED_EVENT_TYPE}"`);
  }

  return {
    eventId: readString(envelope.eventId, "eventId", MAX_ID_LENGTH),
    publishedAt: readTimestamp(envelope.publishedAt, "publishedAt"),
    transaction: readTransaction(envelope.transaction),
  };
}

/**
 * Validate one queue payload.
 *
 * Unknown envelope fields are ignored so a v1 producer can add a field without
 * breaking this consumer, and missing optional fields fall back to the same
 * defaults the ledger applies. Anything that cannot become a complete feature
 * row is rejected with the field path that failed.
 */
export function parseTransactionCreatedEvent(raw: unknown): EventParseResult {
  try {
    return { ok: true, event: readEvent(raw) };
  } catch (error) {
    if (error instanceof EventValidationError) {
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
