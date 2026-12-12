/**
 * Manual transaction builder logic (`manual-transaction`).
 *
 * The data screen's builder sends **one real transaction** through the ledger's
 * existing intake: it selects a seeded employee and merchant from
 * `GET /master-data`, fills amount/currency/occurrence time/description/story,
 * mints a transaction id, and posts exactly one item to
 * `POST /transactions` through the web's `/ledger/*` rewrite.
 *
 * This module owns the pieces worth testing without a browser or a service:
 *
 * - **The master-data read.** `parseMasterData` narrows the listing's body and
 *   fails loudly on a malformed payload, so the selects can never be built from a
 *   half-read list.
 * - **The id.** `generateTransactionId` mints an id inside the ledger's id
 *   grammar (`[A-Za-z0-9][A-Za-z0-9._:-]*`). Submitting exactly one transaction
 *   per id is what the ledger's duplicate rule expects.
 * - **The payload.** `buildManualTransaction` returns the exact
 *   `{ transactions: [ ... ] }` body the ledger accepts, or every problem that
 *   blocks it — it never sends a partial row. It deliberately leaves every
 *   label and risk-engine field out: the ledger transaction has no label
 *   columns since `transaction-outcomes` phase 1, and the label is derived at
 *   read time from the outcome replica.
 * - **The failure view.** `describeIngestFailure` turns the ledger's stable
 *   `{ error: { code, message, details } }` envelope into text the form shows
 *   next to the submit button, validation issues included.
 * - **The pipeline view.** `manualPipelineView` reads the numbers the accepted
 *   response cannot know: the ledger count, the feature-row count, and lag.
 *
 * Rules the builder does not own: policy is never evaluated (the ledger does not
 * evaluate at intake), nothing is persisted in the web app, and the intake rules
 * are unchanged. Amount parsing and `datetime-local` → UTC normalization are
 * imported from the simulator builder, so both forms read a typed amount and a
 * zoneless timestamp the same way.
 */

import { ApiError } from "./client";
import type {
  DataSummaryBody,
  IngestResponseBody,
  MasterDataBody,
  MasterDataDepartment,
  MasterDataEmployee,
  MasterDataMerchant,
} from "./services/types";
import { dollarsToCents, parseOccurrence } from "./simulator-builder";

/** Master data, read through the `/ledger/*` rewrite. */
export const MASTER_DATA_PATH = "/ledger/master-data";

/** Intake, through the same rewrite (the ledger's `POST /transactions`). */
export const TRANSACTIONS_PATH = "/ledger/transactions";

/** The pipeline read model the form refreshes after an accepted submission. */
export const SUMMARY_PATH = "/api/data/summary";

/** The ledger's amount bound: `Transaction.amountCents` is a 32-bit integer. */
export const MAX_AMOUNT_CENTS = 2_147_483_647;

/** The ledger's description bound. */
export const MAX_DESCRIPTION_LENGTH = 500;

/** ISO 4217: three uppercase letters. */
const CURRENCY_PATTERN = /^[A-Z]{3}$/;

/** The ledger's transaction-id grammar. */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

/** Every control value is a string or a boolean, like the simulator builder. */
export interface ManualTransactionForm {
  /** Selected seeded employee. */
  employeeId: string;
  /** Selected seeded merchant. */
  merchantId: string;
  /** Amount in dollars, as typed. */
  amount: string;
  /** ISO 4217 code; upper-cased in the payload. */
  currency: string;
  /** `datetime-local` value (`YYYY-MM-DDTHH:mm`), read as UTC. */
  occurredAt: string;
  description: string;
  /** Story flag: marks the row for the dashboard's policy cases. */
  isStory: boolean;
}

/**
 * The default form.
 *
 * The occurrence time is inside the seeded 2025 window, so the default manual
 * row is replayed by a simulation over the demo range. The operator can move it:
 * a row outside the range is still ingested, it just is not in that replay.
 */
export const DEFAULT_MANUAL_FORM: ManualTransactionForm = {
  employeeId: "",
  merchantId: "",
  amount: "42.50",
  currency: "USD",
  occurredAt: "2025-11-15T12:00",
  description: "Manual test transaction",
  isStory: false,
};

/** One transaction exactly as the ledger's intake contract describes it. */
export interface ManualTransactionRequest {
  transactions: [
    {
      id: string;
      /** ISO 8601 with a zone; the form's UTC-normalized occurrence time. */
      occurredAt: string;
      amountCents: number;
      currency: string;
      description: string;
      isStory: boolean;
      employee: {
        id: string;
        name: string;
        departmentId: string;
        departmentName: string;
        seniority: string;
        country: string;
      };
      merchant: {
        id: string;
        name: string;
        category: string;
        country: string;
        approvedVendor: boolean;
      };
    },
  ];
}

/** A built payload, or the problems that block it. */
export type ManualTransactionBuild =
  | { ok: true; request: ManualTransactionRequest }
  | { ok: false; message: string };

/**
 * What a manual row's label is, now that labels are a read-time view.
 *
 * The ledger row carries no label column, so nothing is "defaulted" at intake:
 * the label view joins the row's occurrence time to the append-only
 * `transaction_outcomes` replica. An observation-free row that has matured reads
 * `clean` by the documented `assumed_clean` rule; one still inside its 90-day
 * window reads `unknown`. This form records no observation.
 */
export const LABEL_DEFAULTS_NOTE =
  "The ledger row carries no label. Labels are derived at read time from transaction_outcomes and the " +
  "row's occurrence time: an observation-free row reads clean (assumed_clean) once its 90-day window has " +
  "elapsed, and unknown while the window is still open. This form records no observation.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(record: Record<string, unknown>, field: string): string | null {
  const value = record[field];
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Narrow the `GET /master-data` body.
 *
 * A malformed body throws instead of producing a half-filled listing: the form
 * must not offer an employee or merchant it cannot describe completely, because
 * the ledger would reject the payload as a master-data conflict.
 */
export function parseMasterData(body: unknown): MasterDataBody {
  if (!isRecord(body)) {
    throw new Error("master-data did not return a JSON object");
  }

  const readList = <T>(
    key: string,
    readRow: (row: Record<string, unknown>) => T | null,
  ): T[] => {
    const rows = body[key];
    if (!Array.isArray(rows)) {
      throw new Error(`master-data did not return a ${key} array`);
    }
    return rows.map((row, index) => {
      const parsed = isRecord(row) ? readRow(row) : null;
      if (parsed === null) {
        throw new Error(`master-data returned a malformed ${key} row at index ${index}`);
      }
      return parsed;
    });
  };

  const department = (row: Record<string, unknown>): MasterDataDepartment | null => {
    const id = readString(row, "id");
    const name = readString(row, "name");
    return id === null || name === null ? null : { id, name };
  };

  const employee = (row: Record<string, unknown>): MasterDataEmployee | null => {
    const id = readString(row, "id");
    const name = readString(row, "name");
    const departmentId = readString(row, "departmentId");
    const departmentName = readString(row, "departmentName");
    const seniority = readString(row, "seniority");
    const country = readString(row, "country");
    if (
      id === null ||
      name === null ||
      departmentId === null ||
      departmentName === null ||
      seniority === null ||
      country === null
    ) {
      return null;
    }
    return { id, name, departmentId, departmentName, seniority, country };
  };

  const merchant = (row: Record<string, unknown>): MasterDataMerchant | null => {
    const id = readString(row, "id");
    const name = readString(row, "name");
    const category = readString(row, "category");
    const country = readString(row, "country");
    if (typeof row.approvedVendor !== "boolean") {
      return null;
    }
    if (id === null || name === null || category === null || country === null) {
      return null;
    }
    return { id, name, category, country, approvedVendor: row.approvedVendor };
  };

  return {
    departments: readList("departments", department),
    employees: readList("employees", employee),
    merchants: readList("merchants", merchant),
  };
}

/**
 * Mint a transaction id for one submission.
 *
 * Time plus randomness keeps two submissions (and two operators) from colliding;
 * the prefix makes a manual row easy to spot in the ledger and the feature table.
 * The result always satisfies the ledger's id grammar.
 */
export function generateTransactionId(
  now: number = Date.now(),
  random: () => number = Math.random,
): string {
  const stamp = now.toString(36);
  const suffix = Math.floor(random() * 36 ** 6)
    .toString(36)
    .padStart(6, "0");
  return `txn_manual_${stamp}_${suffix}`;
}

/** Find the selected master rows; `null` when the selection is missing. */
export function findSelection(
  masterData: MasterDataBody,
  employeeId: string,
  merchantId: string,
): { employee: MasterDataEmployee; merchant: MasterDataMerchant } | null {
  const employee = masterData.employees.find((row) => row.id === employeeId);
  const merchant = masterData.merchants.find((row) => row.id === merchantId);
  return employee === undefined || merchant === undefined ? null : { employee, merchant };
}

/**
 * Build the `POST /transactions` body from the form.
 *
 * Collects every problem before answering, so one round of edits fixes the form.
 * The row is complete or the call does not happen; a partial transaction is never
 * sent. Label and risk-engine fields are intentionally absent — see
 * `LABEL_DEFAULTS_NOTE`.
 */
export function buildManualTransaction(
  form: ManualTransactionForm,
  masterData: MasterDataBody,
  transactionId: string,
): ManualTransactionBuild {
  const problems: string[] = [];

  const employeeId = form.employeeId.trim();
  const merchantId = form.merchantId.trim();
  if (employeeId.length === 0) problems.push("Select an employee");
  if (merchantId.length === 0) problems.push("Select a merchant");
  const selection = findSelection(masterData, employeeId, merchantId);
  if (employeeId.length > 0 && merchantId.length > 0 && selection === null) {
    problems.push("The selected employee or merchant is not in the ledger's master data");
  }

  const id = transactionId.trim();
  if (id.length === 0) {
    problems.push("Transaction id is required");
  } else if (!ID_PATTERN.test(id)) {
    problems.push("Transaction id must be letters, digits, or \".\", \"_\", \":\", \"-\"");
  }

  const amountCents = dollarsToCents(form.amount);
  if (amountCents === null) {
    problems.push("Amount must be a dollar amount, e.g. 42.50");
  } else if (amountCents < 1) {
    problems.push("Amount must be greater than zero");
  } else if (amountCents > MAX_AMOUNT_CENTS) {
    problems.push("Amount is larger than the ledger accepts");
  }

  const currency = form.currency.trim().toUpperCase();
  if (!CURRENCY_PATTERN.test(currency)) {
    problems.push("Currency must be a three-letter ISO 4217 code, e.g. USD");
  }

  const occurredAt = parseOccurrence(form.occurredAt);
  if (occurredAt === null) {
    problems.push("Occurrence time must be a date and time (UTC)");
  }

  const description = form.description.trim();
  if (description.length === 0) {
    problems.push("Description is required");
  } else if (description.length > MAX_DESCRIPTION_LENGTH) {
    problems.push(`Description must be at most ${MAX_DESCRIPTION_LENGTH} characters`);
  }

  if (
    problems.length > 0 ||
    selection === null ||
    amountCents === null ||
    occurredAt === null
  ) {
    return { ok: false, message: problems.join(" · ") };
  }

  const { employee, merchant } = selection;
  return {
    ok: true,
    request: {
      transactions: [
        {
          id,
          occurredAt: occurredAt.toISOString(),
          amountCents,
          currency,
          description,
          isStory: form.isStory,
          employee: {
            id: employee.id,
            name: employee.name,
            departmentId: employee.departmentId,
            departmentName: employee.departmentName,
            seniority: employee.seniority,
            country: employee.country,
          },
          merchant: {
            id: merchant.id,
            name: merchant.name,
            category: merchant.category,
            country: merchant.country,
            approvedVendor: merchant.approvedVendor,
          },
        },
      ],
    },
  };
}

/** A rejected call, ready to render: the service's code, message, and issues. */
export interface IngestFailure {
  /** The service's stable `error.code`, when it sent one. */
  code: string | null;
  message: string;
  /** One line per `error.details` entry (`field: message`). */
  details: string[];
}

/**
 * Turn a failed `POST /transactions` into the form's error text.
 *
 * The ledger answers `400 INVALID_BATCH` / `MASTER_DATA_CONFLICT` with per-row
 * issues, `503 STORE_UNAVAILABLE`, and `500 INGEST_FAILED`; a transport failure
 * has no code at all. The form shows the message plus every issue, and never
 * claims a row was created.
 */
export function describeIngestFailure(error: unknown): IngestFailure {
  const message = error instanceof Error ? error.message : String(error);
  if (!(error instanceof ApiError)) {
    return { code: null, message, details: [] };
  }

  const details: string[] = [];
  if (Array.isArray(error.details)) {
    for (const entry of error.details) {
      if (!isRecord(entry)) continue;
      const text = readString(entry, "message");
      if (text === null) continue;
      const field = readString(entry, "field");
      details.push(field === null ? text : `${field}: ${text}`);
    }
  }

  return { code: error.code ?? null, message: error.message, details };
}

/** The pipeline numbers after a submission; the accepted response cannot know them. */
export interface ManualPipelineView {
  /** Committed ledger transactions; `null` when the ledger could not be read. */
  ledgerTransactions: number | null;
  /** Live feature rows in the analytics store. */
  featureRows: number;
  /** Committed transactions with no feature row; `null` when unmeasurable. */
  lag: number | null;
  /** Events the consumer applied (a counter; duplicates count again). */
  processedEvents: number;
  /** True when the ledger is readable and reports no undrained events. */
  caughtUp: boolean;
}

/** Read the pipeline numbers the builder shows next to its accepted count. */
export function manualPipelineView(summary: DataSummaryBody): ManualPipelineView {
  return {
    ledgerTransactions: summary.ledger.transactions,
    featureRows: summary.featureRows,
    lag: summary.lag,
    processedEvents: summary.ingest.processedEventCount,
    caughtUp: summary.lag === 0,
  };
}

/** Describe an accepted response in the terms the spec uses. */
export function describeAccepted(
  response: IngestResponseBody,
  pipeline: ManualPipelineView | null,
): string {
  if (response.accepted === 1 && response.rejected === 0) {
    return pipeline === null
      ? "Accepted by the ledger — queued fire-and-forget. Refresh the pipeline to see the feature row appear."
      : pipeline.caughtUp
        ? "Accepted by the ledger and already applied: the pipeline reports no undrained events, so the feature row exists."
        : "Accepted by the ledger — queued fire-and-forget. The pipeline still reports lag, so the feature row does not exist yet.";
  }
  if (response.rejected > 0 && response.accepted === 0) {
    return "Rejected as an already-committed duplicate: the ledger kept the first write, so no new row was created.";
  }
  return `Accepted ${response.accepted}, rejected ${response.rejected}.`;
}
