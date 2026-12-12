/**
 * Errors the transaction intake can raise after validation.
 *
 * The route maps them to the documented status codes; nothing else escapes the
 * service layer as a typed error.
 */

import type { ValidationIssue } from "./contract.js";

/** The ledger store is unset or unreachable; the route answers 503. */
export class StoreUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreUnavailableError";
  }
}

/**
 * Referenced master data conflicts with rows already committed in the ledger.
 * The route answers 400 with the conflict issues; the database transaction rolls
 * back, so the batch persists nothing.
 */
export class MasterDataConflictError extends Error {
  readonly issues: ValidationIssue[];

  constructor(issues: ValidationIssue[]) {
    super(
      `${issues.length} referenced master-data row(s) conflict with the ledger; nothing was persisted`,
    );
    this.name = "MasterDataConflictError";
    this.issues = issues;
  }
}
