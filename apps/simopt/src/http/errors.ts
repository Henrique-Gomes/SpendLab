/**
 * The stable error envelope for the simopt HTTP API.
 *
 * Every simopt route that can fail answers `{ error: { code, message, details? } }`
 * — the same envelope the ledger's intake uses and the pre-split Next.js API
 * returned, so the web UI keeps one error path. `code` is the contract (stable,
 * upper snake case); `message` is for humans and may change.
 *
 * The handlers ported in task 4.7 reuse this module; task 4.5 introduced it for
 * `GET /api/data/summary`.
 */

import type { FastifyError, FastifyInstance, FastifyReply } from "fastify";
import type { ZodError } from "zod";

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

/** A request payload failed validation: 400. */
export const INVALID_PAYLOAD = "INVALID_PAYLOAD";

/** A query parameter is invalid: 400. */
export const INVALID_QUERY = "INVALID_QUERY";

/** A date parameter could not be parsed: 400. */
export const INVALID_DATE = "INVALID_DATE";

/** `from` is later than `to`: 400. */
export const INVALID_RANGE = "INVALID_RANGE";

/** The policy does not exist: 404. */
export const POLICY_NOT_FOUND = "POLICY_NOT_FOUND";

/** The policy version does not exist: 404. */
export const POLICY_VERSION_NOT_FOUND = "POLICY_VERSION_NOT_FOUND";

/** The simulation baseline version does not exist: 404. */
export const BASELINE_VERSION_NOT_FOUND = "BASELINE_VERSION_NOT_FOUND";

/** The analytics dataset has never been ingested: 422. */
export const DATASET_NOT_SEEDED = "DATASET_NOT_SEEDED";

/** The dataset is too small for the optimizer: 422. */
export const INSUFFICIENT_DATA = "INSUFFICIENT_DATA";

/** Too few matured labeled rows for the optimizer: 422. */
export const INSUFFICIENT_LABELED_DATA = "INSUFFICIENT_LABELED_DATA";

/** The policy list read failed: 500. */
export const POLICIES_FAILED = "POLICIES_FAILED";

/** A policy read failed: 500. */
export const POLICY_READ_FAILED = "POLICY_READ_FAILED";

/** Saving a draft failed: 500. */
export const VERSION_CREATE_FAILED = "VERSION_CREATE_FAILED";

/** Saving and activating a version failed: 500. */
export const VERSION_ACTIVATE_FAILED = "VERSION_ACTIVATE_FAILED";

/** Activation failed: 500. */
export const ACTIVATION_FAILED = "ACTIVATION_FAILED";

/** Comparing versions failed: 500. */
export const COMPARE_FAILED = "COMPARE_FAILED";

/** Simulation failed: 500. */
export const SIMULATION_FAILED = "SIMULATION_FAILED";

/** Single-transaction evaluation failed: 500. */
export const EVALUATION_FAILED = "EVALUATION_FAILED";

/** Optimization failed: 500. */
export const OPTIMIZATION_FAILED = "OPTIMIZATION_FAILED";

/** An unhandled request error: 500. */
export const INTERNAL_ERROR = "INTERNAL_ERROR";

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

/** The pre-split `validationError`: 400 `INVALID_PAYLOAD` with the Zod issues. */
export function validationError(reply: FastifyReply, error: ZodError) {
  return reply
    .code(400)
    .send(errorBody(INVALID_PAYLOAD, "Request validation failed", error.issues));
}

/**
 * Translate framework-level request errors into the stable envelope.
 *
 * Fastify rejects a malformed or empty JSON body before a handler runs, with its
 * own `{ statusCode, error, message }` shape. The pre-split handlers read
 * `request.json().catch(() => null)` and answered a 400 through their Zod schema,
 * so this handler keeps the status and the envelope for the same case. Route
 * handlers that catch their own errors are unaffected, and a thrown error with no
 * status is a 500 `INTERNAL_ERROR`.
 */
export function registerErrorEnvelope(app: FastifyInstance): void {
  app.setErrorHandler((error: FastifyError, request, reply) => {
    const status = error.statusCode ?? 500;
    if (status >= 400 && status < 500) {
      return reply
        .code(status)
        .send(errorBody(INVALID_PAYLOAD, "Request validation failed", { message: error.message }));
    }
    request.log.error({ err: error }, "unhandled request error");
    return reply.code(500).send(errorBody(INTERNAL_ERROR, describeError(error)));
  });
}
