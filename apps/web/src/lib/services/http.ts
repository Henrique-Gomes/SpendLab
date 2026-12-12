/**
 * The one HTTP boundary between the web app and the two services.
 *
 * `apps/web` has no database of its own after the split: server components and
 * route handlers read the ledger and simopt over HTTP instead.
 * Every call goes through `requestServiceJson`, so there is a single place that
 * resolves the service URL, pins the caching policy, bounds the round trip, and
 * turns a transport failure, a non-2xx answer, or an unparsable body into a
 * typed `ServiceError`.
 *
 * These helpers are **server-only**: they read `process.env` and are meant for
 * server components, route handlers, and server actions. Do not import them from
 * a `"use client"` module — the browser must keep using the same-origin
 * `/api/*` and `/ledger/*` paths, which `next.config.ts` rewrites to the
 * services (so no CORS layer exists or is needed).
 *
 * Failure model:
 * - `UNREACHABLE` / `TIMEOUT` — the request never produced a response.
 * - `INVALID_JSON` — a response arrived but was not JSON.
 * - `INVALID_BODY` — JSON arrived but the success payload was not the documented
 *   shape (for example an HTML error page serialized by an intermediary).
 * - `HTTP_ERROR` — the service answered with a status the caller does not
 *   accept. `status` is that status, and `serviceCode`/`details` carry the
 *   service's stable `{ error: { code, message, details? } }` envelope when it
 *   sent one, so a page can branch on `POLICY_NOT_FOUND` or `STORE_UNAVAILABLE`
 *   exactly as it does today.
 */

/** The two services the web app talks to. */
export type ServiceName = "simopt" | "ledger";

/** Stable failure categories; see the module comment. */
export type ServiceErrorCode =
  | "UNREACHABLE"
  | "TIMEOUT"
  | "INVALID_JSON"
  | "INVALID_BODY"
  | "HTTP_ERROR";

/**
 * Round-trip budget for one service call.
 *
 * Every endpoint these helpers call answers from Postgres in milliseconds; the
 * budget only bounds a hung service so a page fails instead of hanging forever.
 * The long operations (sandbox reset, drain) are not called from these helpers.
 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

/** The `{ error: { code, message, details? } }` envelope both services use. */
interface ErrorEnvelope {
  code?: string;
  message?: string;
  details?: unknown;
}

export interface ServiceErrorInit {
  service: ServiceName;
  code: ServiceErrorCode;
  message: string;
  /** HTTP status; `0` when no response was received. */
  status?: number;
  /** The service's own stable `error.code`, when it sent the envelope. */
  serviceCode?: string;
  /** The service's `error.details`, when it sent the envelope. */
  details?: unknown;
  /** The original failure, kept for logging. */
  cause?: unknown;
}

/** A service call that did not produce a usable success response. */
export class ServiceError extends Error {
  readonly service: ServiceName;
  readonly code: ServiceErrorCode;
  readonly status: number;
  readonly serviceCode?: string;
  readonly details?: unknown;

  constructor(init: ServiceErrorInit) {
    super(init.message, { cause: init.cause });
    this.name = "ServiceError";
    this.service = init.service;
    this.code = init.code;
    this.status = init.status ?? 0;
    this.serviceCode = init.serviceCode;
    this.details = init.details;
  }
}

/** True when a call failed because the service answered `404`. */
export function isNotFound(error: unknown): boolean {
  return error instanceof ServiceError && error.status === 404;
}

/** Narrow a JSON value to an object (arrays are not objects here). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Build the `INVALID_BODY` failure for a payload that failed its shape check. */
export function invalidBody(service: ServiceName, message: string): ServiceError {
  return new ServiceError({ service, code: "INVALID_BODY", message });
}

/**
 * Read a service base URL from the environment.
 *
 * The default applies when the variable is unset, empty, or whitespace, and a
 * trailing slash is removed so joins never produce `//`. `env[name]` is read
 * dynamically (not `process.env.SIMOPT_URL`) so the value stays a runtime lookup
 * in the server bundle instead of a build-time constant.
 */
export function readServiceUrl(
  name: string,
  fallback: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const value = env[name]?.trim();
  return (value && value.length > 0 ? value : fallback).replace(/\/+$/, "");
}

/** Join a base URL and an absolute path with exactly one separator. */
export function joinServiceUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

export interface ServiceJsonRequest {
  service: ServiceName;
  /** Absolute URL, normally built with `joinServiceUrl`. */
  url: string;
  /** Request overrides; `cache: "no-store"` and the signal always win. */
  init?: RequestInit;
  /**
   * Statuses whose body is still a legitimate answer. The health endpoints use
   * this: a `503` health body reports *which* store is down, which is more
   * useful to a page than a thrown transport error.
   */
  acceptStatuses?: readonly number[];
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbort(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  );
}

function errorEnvelope(body: unknown): ErrorEnvelope | undefined {
  if (!isRecord(body) || !isRecord(body.error)) {
    return undefined;
  }
  const { code, message, details } = body.error;
  return {
    code: typeof code === "string" ? code : undefined,
    message: typeof message === "string" ? message : undefined,
    details,
  };
}

/**
 * GET (or POST) a service endpoint and return its parsed JSON body.
 *
 * The body is returned as `unknown`: each helper below narrows the shape it
 * documents. Failures are always `ServiceError`s, never raw `fetch` errors.
 */
export async function requestServiceJson(request: ServiceJsonRequest): Promise<unknown> {
  const { service, url, init, acceptStatuses = [] } = request;

  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      // The UI is always-on and reads live pipeline state: never cache.
      cache: "no-store",
      headers: { accept: "application/json", ...init?.headers },
      signal: AbortSignal.timeout(DEFAULT_REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = isAbort(error);
    throw new ServiceError({
      service,
      code: timedOut ? "TIMEOUT" : "UNREACHABLE",
      status: 0,
      message: timedOut
        ? `${service} did not answer ${url} within ${DEFAULT_REQUEST_TIMEOUT_MS} ms`
        : `${service} is unreachable at ${url}: ${describeError(error)}`,
      cause: error,
    });
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    throw new ServiceError({
      service,
      code: "INVALID_JSON",
      status: response.status,
      message: `${service} answered ${response.status} ${response.statusText} with a non-JSON body`,
      cause: error,
    });
  }

  if (!response.ok && !acceptStatuses.includes(response.status)) {
    const envelope = errorEnvelope(body);
    const status = `${response.status} ${response.statusText}`.trim();
    throw new ServiceError({
      service,
      code: "HTTP_ERROR",
      status: response.status,
      serviceCode: envelope?.code,
      details: envelope?.details,
      message: envelope?.message ?? `${service} answered ${status} for ${url}`,
    });
  }

  return body;
}

/**
 * Assert that a parsed body is a JSON object.
 *
 * `what` names the call in the message (`GET /api/policies`), so a shape failure
 * points at the contract that broke instead of at the helper.
 */
export function expectRecord(service: ServiceName, what: string, body: unknown): Record<string, unknown> {
  if (!isRecord(body)) {
    throw invalidBody(service, `${what} did not return a JSON object`);
  }
  return body;
}
