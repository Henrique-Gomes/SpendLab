/**
 * The stable error envelope for the simopt HTTP API.
 *
 * Every simopt route that can fail answers `{ error: { code, message, details? } }`
 * — the same envelope the ledger's intake uses and the pre-split Next.js API
 * returned, so the web UI keeps one error path. `code` is the contract (stable,
 * upper snake case); `message` is for humans and may change.
 *
 * The handlers ported in task 4.7 reuse this module; task 4.5 introduces it for
 * `GET /api/data/summary`.
 */

/** Error envelope returned by the API. */
export interface ErrorEnvelope {
  error: {
    /** Stable machine-readable code, e.g. `STORE_UNAVAILABLE`. */
    code: string;
    /** Human-readable explanation. */
    message: string;
    /** Optional structured context (field paths, issues, …). */
    details?: unknown;
  };
}

/** A store the route needs is unset, unreachable, or failed its read: 503. */
export const STORE_UNAVAILABLE = "STORE_UNAVAILABLE";

/** A read the route depends on failed unexpectedly: 500. */
export const SUMMARY_FAILED = "SUMMARY_FAILED";

/** `POST /admin/drain` could not process the queue: 500. */
export const DRAIN_FAILED = "DRAIN_FAILED";

/** A reset step failed and the sandbox may be partially reset: 500. */
export const RESET_FAILED = "RESET_FAILED";

/** Build the envelope. `details` is omitted when there is nothing to add. */
export function errorBody(code: string, message: string, details?: unknown): ErrorEnvelope {
  const error: ErrorEnvelope["error"] = { code, message };
  if (details !== undefined) {
    error.details = details;
  }
  return { error };
}

/** Render any thrown value as a message for the envelope. */
export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
