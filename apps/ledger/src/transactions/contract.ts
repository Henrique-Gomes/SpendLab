/**
 * Wire contract for `POST /transactions`.
 *
 * The ledger owns the transaction batch contract: it is the single shape the
 * deterministic seed loader and later tests post, so it carries every field the
 * `TransactionCreated` v1 event needs (identity, time, amount, currency,
 * description, story flag, employee/department and merchant identity and
 * attributes, and the outcome-label and risk-engine score fields). Derived
 * analytics features (time-of-day, spend aggregates, velocity/duplicate counts,
 * z-score, new-merchant and country-mismatch flags) are simopt's and are
 * rejected here as unknown fields.
 *
 * The event envelope itself (`schemaVersion`, `eventId`, `publishedAt`) is added
 * by the publisher in task 3.3; this module only defines what the ledger stores
 * and hands to that publisher.
 */

/** ISO 8601 timestamp with an explicit offset, e.g. `2025-01-14T10:32:00.000Z`. */
export const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

/** Transaction, employee, merchant, and department ids. */
export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

/** `Transaction.amountCents` is a 32-bit signed integer in Postgres. */
export const MAX_AMOUNT_CENTS = 2_147_483_647;

export const MAX_ID_LENGTH = 128;
export const MAX_DESCRIPTION_LENGTH = 500;
export const MAX_NAME_LENGTH = 200;
export const MAX_LABEL_FIELD_LENGTH = 100;

/** ISO 3166-1 alpha-2, uppercase (`US`, `GB`, ...). */
export const COUNTRY_PATTERN = /^[A-Z]{2}$/;

/** ISO 4217, uppercase (`USD`, `EUR`, ...). */
export const CURRENCY_PATTERN = /^[A-Z]{3}$/;

export const DEFAULT_CURRENCY = "USD";

/** Upper bound for a JSON batch body. The seed chunks its 30,010 rows. */
export const MAX_BATCH_BODY_BYTES = 16 * 1024 * 1024;

/** Outcome-label vocabulary. Mirrors the domain label vocabulary; labels never enter policy context. */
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

/** Outcome sources allowed for each matured label. */
export const OUTCOME_SOURCES_BY_LABEL: Record<Exclude<RiskOutcome, "unknown">, readonly OutcomeSource[]> = {
  bad: ["chargeback", "audit_finding"],
  clean: ["manager_override", "assumed_clean"],
};

export const DEFAULT_RISK_OUTCOME: RiskOutcome = "unknown";
export const DEFAULT_RISK_TYPE = "none";
export const DEFAULT_OUTCOME_SOURCE: OutcomeSource = "pending";

/** Maximum risk-engine score (0-100). */
export const MAX_RISK_SCORE = 100;

/** One transaction as posted to `POST /transactions`. */
export interface IngestTransactionRequest {
  id: string;
  occurredAt: string;
  amountCents: number;
  currency?: string;
  description: string;
  isStory?: boolean;
  employee: IngestEmployeeRequest;
  merchant: IngestMerchantRequest;
  riskOutcome?: RiskOutcome;
  riskType?: string;
  outcomeSource?: OutcomeSource;
  labelMaturedAt?: string | null;
  riskScore?: number | null;
  riskEngineVersion?: string | null;
  riskScoreAsOf?: string | null;
}

/** Employee master data referenced by a transaction row. */
export interface IngestEmployeeRequest {
  id: string;
  name: string;
  departmentId: string;
  departmentName: string;
  seniority: string;
  country: string;
}

/** Merchant master data referenced by a transaction row. */
export interface IngestMerchantRequest {
  id: string;
  name: string;
  category: string;
  country: string;
  approvedVendor?: boolean;
}

/** Request body accepted by `POST /transactions`. */
export interface IngestRequest {
  transactions: IngestTransactionRequest[];
}

/** Department master row derived from the batch. */
export interface IngestDepartment {
  id: string;
  name: string;
}

/** Employee master row derived from the batch. */
export interface IngestEmployee {
  id: string;
  name: string;
  departmentId: string;
  departmentName: string;
  seniority: string;
  country: string;
}

/** Merchant master row derived from the batch. */
export interface IngestMerchant {
  id: string;
  name: string;
  category: string;
  country: string;
  approvedVendor: boolean;
}

/**
 * A validated, normalized transaction row: every default applied, dates parsed.
 * These are exactly the fields the `TransactionCreated` v1 payload will carry.
 */
export interface IngestTransaction {
  id: string;
  occurredAt: Date;
  amountCents: number;
  currency: string;
  description: string;
  isStory: boolean;
  employee: IngestEmployee;
  merchant: IngestMerchant;
  riskOutcome: RiskOutcome;
  riskType: string;
  outcomeSource: OutcomeSource;
  labelMaturedAt: Date | null;
  riskScore: number | null;
  riskEngineVersion: string | null;
  riskScoreAsOf: Date | null;
}

/** A validated batch plus the deduplicated master data it references. */
export interface IngestBatch {
  transactions: IngestTransaction[];
  departments: IngestDepartment[];
  employees: IngestEmployee[];
  merchants: IngestMerchant[];
}

/** One problem found while validating a batch. */
export interface ValidationIssue {
  /** Zero-based index of the transaction row, when the issue is row-scoped. */
  index?: number;
  /** Transaction id when the row carried a usable one. */
  transactionId?: string;
  /** Dot path inside the row, e.g. `employee.country`. */
  field?: string;
  message: string;
}

export type ParseResult =
  | { ok: true; batch: IngestBatch }
  | {
      ok: false;
      code: "EMPTY_BATCH" | "INVALID_BATCH";
      message: string;
      issues: ValidationIssue[];
    };

/** `201` body: every row accepted, or some rows rejected as already-committed duplicates. */
export interface IngestResponse {
  accepted: number;
  rejected: number;
}

/** Stable error envelope shared with the rest of the API surface. */
export interface ErrorEnvelope {
  error: {
    code: string;
    message: string;
    details?: ValidationIssue[];
  };
}
