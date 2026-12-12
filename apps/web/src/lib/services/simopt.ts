/**
 * Simopt service reads for the web UI.
 *
 * These are the HTTP equivalents of the Prisma helpers the six server
 * components used to import (the pre-split policy, dataset, and data-summary
 * modules). Tasks 5.2a/5.2b switched every page over and task 5.4 deleted those
 * helpers, so these are the web app's only read path into simopt.
 *
 * Base URL: `SIMOPT_URL`, default `http://127.0.0.1:4020` (the service's own
 * default port). Server components call the service directly — they must not
 * fetch through the Next proxy, which exists for the browser — so the URL is
 * read here rather than derived from the incoming request.
 *
 * Every helper is `no-store` and surfaces failures as `ServiceError`
 * (`./http.ts`). The two documented exceptions are deliberate:
 * - `getPolicy()` resolves to `null` on `404 POLICY_NOT_FOUND`, which is what a
 *   page needs to call `notFound()`;
 * - `getSimoptHealth()` returns a `503` body instead of throwing, because the
 *   body names the store that is down.
 */

import {
  expectRecord,
  invalidBody,
  isNotFound,
  isRecord,
  joinServiceUrl,
  readServiceUrl,
  requestServiceJson,
} from "./http";
import type {
  DataSummaryBody,
  PolicyCompareBody,
  PolicyResponse,
  PolicyVersionResponse,
  SimoptHealthBody,
} from "./types";

/** Environment variable holding the simopt base URL. */
export const SIMOPT_URL_VAR = "SIMOPT_URL";

/** Default simopt base URL: the service's loopback port. */
export const DEFAULT_SIMOPT_URL = "http://127.0.0.1:4020";

const SERVICE = "simopt";

/** Resolve the simopt base URL (`SIMOPT_URL`, trailing slash removed). */
export function simoptBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  return readServiceUrl(SIMOPT_URL_VAR, DEFAULT_SIMOPT_URL, env);
}

/** Call one simopt path and return its parsed JSON body. */
async function simoptRequest(
  path: string,
  acceptStatuses: readonly number[] = [],
): Promise<unknown> {
  return requestServiceJson({
    service: SERVICE,
    url: joinServiceUrl(simoptBaseUrl(), path),
    acceptStatuses,
  });
}

/** `GET /api/policies` — every policy with its active version and history. */
export async function listPolicies(): Promise<PolicyResponse[]> {
  const body = expectRecord(SERVICE, "GET /api/policies", await simoptRequest("/api/policies"));
  if (!Array.isArray(body.policies)) {
    throw invalidBody(SERVICE, "GET /api/policies did not return a policies array");
  }
  return body.policies as PolicyResponse[];
}

/**
 * `GET /api/policies/:id` — one policy with its active version and history.
 *
 * Resolves to `null` when simopt answers `404 POLICY_NOT_FOUND`, so a page can
 * `notFound()` without branching on transport errors.
 */
export async function getPolicy(id: string): Promise<PolicyResponse | null> {
  let body: unknown;
  try {
    body = await simoptRequest(`/api/policies/${encodeURIComponent(id)}`);
  } catch (error) {
    if (isNotFound(error)) {
      return null;
    }
    throw error;
  }

  const record = expectRecord(SERVICE, "GET /api/policies/:id", body);
  if (record.policy === null) {
    // Defensive: the service answers 404 for a missing policy, so a 200 with
    // `policy: null` is a contract violation the page must not have to handle.
    return null;
  }
  return expectRecord(
    SERVICE,
    "GET /api/policies/:id policy",
    record.policy,
  ) as unknown as PolicyResponse;
}

/**
 * The version history of one policy, newest first.
 *
 * The detail endpoint already carries the full history, so this narrows that
 * response instead of issuing a second request. Resolves to `null` when the
 * policy does not exist.
 */
export async function getPolicyVersions(policyId: string): Promise<PolicyVersionResponse[] | null> {
  const policy = await getPolicy(policyId);
  return policy === null ? null : policy.versions;
}

/**
 * One version of one policy, or `null` when the policy or the version is
 * missing. The editor shell and the compare screens need exactly this lookup.
 */
export async function getPolicyVersion(
  policyId: string,
  version: number,
): Promise<PolicyVersionResponse | null> {
  const versions = await getPolicyVersions(policyId);
  if (versions === null) {
    return null;
  }
  return versions.find((candidate) => candidate.version === version) ?? null;
}

/**
 * `GET /api/policies/:id/compare?from=&to=` — the structural diff between two
 * immutable versions, plus each side's stored metrics.
 *
 * Out-of-range versions are the service's `404 POLICY_VERSION_NOT_FOUND` and
 * malformed numbers its `400 INVALID_QUERY`; both arrive as `ServiceError`.
 */
export async function comparePolicyVersions(
  policyId: string,
  from: number,
  to: number,
): Promise<PolicyCompareBody> {
  const query = new URLSearchParams({ from: String(from), to: String(to) });
  const body = await simoptRequest(
    `/api/policies/${encodeURIComponent(policyId)}/compare?${query.toString()}`,
  );
  const record = expectRecord(SERVICE, "GET /api/policies/:id/compare", body);
  if (!Array.isArray(record.diffs)) {
    throw invalidBody(SERVICE, "GET /api/policies/:id/compare did not return a diffs array");
  }
  if (!isRecord(record.from) || !isRecord(record.to)) {
    throw invalidBody(SERVICE, "GET /api/policies/:id/compare did not return both versions");
  }
  return record as unknown as PolicyCompareBody;
}

/**
 * `GET /api/data/summary` — the dataset read model of the dashboard and the data
 * screen: dataset metadata, derived label coverage, the story sample, the active
 * policy block, analytics totals (feature and outcome replica rows), both
 * ingest watermarks, ledger totals, and both lags.
 *
 * The outcome fields are required, not tolerated: since
 * `transaction-outcomes` phase 3 the summary always reports the replica count,
 * the outcome watermark, and the outcome lag, and a body that omits them is a
 * contract violation. Accepting their absence is what left the screens showing
 * a label view without an outcome state.
 */
export async function getDataSummary(): Promise<DataSummaryBody> {
  const body = expectRecord(
    SERVICE,
    "GET /api/data/summary",
    await simoptRequest("/api/data/summary"),
  );
  if (
    typeof body.featureRows !== "number" ||
    typeof body.outcomeRows !== "number" ||
    !isRecord(body.transactions) ||
    !isRecord(body.ingest) ||
    !isRecord(body.outcomeIngest) ||
    !isRecord(body.ledger) ||
    !(body.ledger.outcomes === null || typeof body.ledger.outcomes === "number") ||
    !Array.isArray(body.stories) ||
    !(body.labels === null || isRecord(body.labels)) ||
    body.lag === undefined ||
    body.outcomeLag === undefined
  ) {
    throw invalidBody(SERVICE, "GET /api/data/summary did not return the dataset read model");
  }
  return body as unknown as DataSummaryBody;
}

/**
 * Simopt's own `GET /health`.
 *
 * A `503` is a valid answer: the body reports which store is down, which is what
 * the pipeline panel shows. Only a transport failure or a malformed body throws.
 */
export async function getSimoptHealth(): Promise<SimoptHealthBody> {
  const body = expectRecord(SERVICE, "GET /health", await simoptRequest("/health", [503]));
  if (typeof body.ok !== "boolean") {
    throw invalidBody(SERVICE, "GET /health did not return an ok flag");
  }
  return body as unknown as SimoptHealthBody;
}
