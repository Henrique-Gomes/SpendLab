import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ServiceError } from "./http";
import {
  comparePolicyVersions,
  getDataSummary,
  getPolicy,
  getPolicyVersion,
  getPolicyVersions,
  getSimoptHealth,
  listPolicies,
} from "./simopt";

/**
 * These tests stub the global `fetch` and `SIMOPT_URL`: the helpers do no
 * network work of their own, so the request URL, the cache policy, and every
 * failure mapping are asserted directly.
 */

const versionOne = {
  id: "pv_1",
  policyId: "pol_1",
  version: 1,
  name: "Baseline",
  description: "Baseline policy.",
  config: { limits: {}, rules: {}, exceptions: {}, categories: { blocked: [] } },
  configHash: "hash_1",
  status: "active",
  metrics: null,
  createdAt: "2025-01-01T00:00:00.000Z",
};

const versionTwo = {
  ...versionOne,
  id: "pv_2",
  version: 2,
  configHash: "hash_2",
  status: "draft",
  createdAt: "2025-02-01T00:00:00.000Z",
};

const policy = {
  id: "pol_1",
  name: "Corporate spend",
  activeVersionId: "pv_1",
  activeVersion: versionOne,
  versions: [versionTwo, versionOne],
  createdAt: "2025-01-01T00:00:00.000Z",
};

const dataSummary = {
  dataset: null,
  labels: null,
  stories: [],
  policy: null,
  transactions: { count: 0, amountCents: 0, firstAt: null, lastAt: null, stories: 0 },
  featureRows: 0,
  outcomeRows: 0,
  ingest: {
    lastProcessedEventAt: null,
    processedEventCount: 0,
    lastEventId: null,
    updatedAt: null,
  },
  outcomeIngest: {
    lastProcessedEventAt: null,
    processedEventCount: 0,
    lastEventId: null,
    updatedAt: null,
  },
  ledger: { status: "up", transactions: 0, outcomes: 0, employees: 0, merchants: 0, departments: 0 },
  lag: 0,
  outcomeLag: 0,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Stub `fetch` with a JSON body; a fresh `Response` is built per call. */
function stubJson(body: unknown, status = 200): void {
  fetchMock.mockImplementation(async () => jsonResponse(body, status));
}

/** Stub `fetch` with a transport-level rejection. */
function stubRejection(error: unknown): void {
  fetchMock.mockImplementation(async () => {
    throw error;
  });
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("SIMOPT_URL", "http://simopt.test");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function firstCall(): { url: string; init: RequestInit } {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  return { url, init };
}

describe("listPolicies", () => {
  it("calls GET /api/policies with no-store and returns the policies", async () => {
    stubJson({ policies: [policy] });

    await expect(listPolicies()).resolves.toEqual([policy]);

    const { url, init } = firstCall();
    expect(url).toBe("http://simopt.test/api/policies");
    expect(init).toMatchObject({ cache: "no-store", headers: { accept: "application/json" } });
  });

  it("tolerates a trailing slash on SIMOPT_URL and falls back to the default when it is blank", async () => {
    stubJson({ policies: [] });
    vi.stubEnv("SIMOPT_URL", "http://simopt.test/");
    await listPolicies();
    expect(firstCall().url).toBe("http://simopt.test/api/policies");

    fetchMock.mockClear();
    vi.stubEnv("SIMOPT_URL", "  ");
    await listPolicies();
    expect(firstCall().url).toBe("http://127.0.0.1:4020/api/policies");
  });

  it("reports a malformed list body as INVALID_BODY", async () => {
    stubJson({ policies: "nope" });
    await expect(listPolicies()).rejects.toMatchObject({
      name: "ServiceError",
      code: "INVALID_BODY",
      service: "simopt",
    });
  });
});

describe("getPolicy", () => {
  it("returns the policy from GET /api/policies/:id", async () => {
    stubJson({ policy });

    await expect(getPolicy("pol_1")).resolves.toEqual(policy);
    expect(firstCall().url).toBe("http://simopt.test/api/policies/pol_1");
  });

  it("encodes the id", async () => {
    stubJson({ policy });
    await getPolicy("pol/1");
    expect(firstCall().url).toBe("http://simopt.test/api/policies/pol%2F1");
  });

  it("resolves to null on 404 POLICY_NOT_FOUND", async () => {
    stubJson({ error: { code: "POLICY_NOT_FOUND", message: "Policy not found" } }, 404);
    await expect(getPolicy("missing")).resolves.toBeNull();
  });

  it("throws a ServiceError carrying the envelope on 500", async () => {
    stubJson(
      { error: { code: "POLICY_READ_FAILED", message: "connection refused", details: { step: "read" } } },
      500,
    );

    const error = await getPolicy("pol_1").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ServiceError);
    expect(error).toMatchObject({
      code: "HTTP_ERROR",
      status: 500,
      serviceCode: "POLICY_READ_FAILED",
      message: "connection refused",
      details: { step: "read" },
    });
  });

  it("throws a ServiceError when the service is unreachable", async () => {
    stubRejection(new TypeError("fetch failed"));
    await expect(getPolicy("pol_1")).rejects.toMatchObject({
      code: "UNREACHABLE",
      status: 0,
      service: "simopt",
    });
  });

  it("maps an aborted request to TIMEOUT", async () => {
    stubRejection(new DOMException("The operation timed out", "TimeoutError"));
    await expect(getPolicy("pol_1")).rejects.toMatchObject({ code: "TIMEOUT", status: 0 });
  });

  it("rejects a non-JSON body", async () => {
    fetchMock.mockImplementation(async () => new Response("<html>error</html>", { status: 200 }));
    await expect(getPolicy("pol_1")).rejects.toMatchObject({ code: "INVALID_JSON", status: 200 });
  });
});

describe("policy versions", () => {
  it("returns the history newest first and finds one version by number", async () => {
    stubJson({ policy });

    await expect(getPolicyVersions("pol_1")).resolves.toEqual([versionTwo, versionOne]);
    await expect(getPolicyVersion("pol_1", 2)).resolves.toEqual(versionTwo);
    await expect(getPolicyVersion("pol_1", 9)).resolves.toBeNull();
  });

  it("resolves both to null when the policy does not exist", async () => {
    stubJson({ error: { code: "POLICY_NOT_FOUND", message: "Policy not found" } }, 404);

    await expect(getPolicyVersions("missing")).resolves.toBeNull();
    await expect(getPolicyVersion("missing", 1)).resolves.toBeNull();
  });
});

describe("comparePolicyVersions", () => {
  it("sends from/to as the query and returns the diff body", async () => {
    const body = {
      from: {
        id: "pv_1",
        version: 1,
        name: "Baseline",
        description: "Baseline policy.",
        status: "active",
        metrics: null,
      },
      to: {
        id: "pv_2",
        version: 2,
        name: "Baseline",
        description: "Baseline policy.",
        status: "draft",
        metrics: null,
      },
      diffs: [{ path: "limits.perTransactionCents", before: 1, after: 2, direction: "looser", label: "Limit" }],
    };
    stubJson(body);

    await expect(comparePolicyVersions("pol_1", 1, 2)).resolves.toEqual(body);
    expect(firstCall().url).toBe(
      "http://simopt.test/api/policies/pol_1/compare?from=1&to=2",
    );
  });

  it("surfaces the service's 404 for an unknown version", async () => {
    stubJson({ error: { code: "POLICY_VERSION_NOT_FOUND", message: "Policy version not found" } }, 404);

    await expect(comparePolicyVersions("pol_1", 1, 9)).rejects.toMatchObject({
      code: "HTTP_ERROR",
      status: 404,
      serviceCode: "POLICY_VERSION_NOT_FOUND",
    });
  });
});

describe("getDataSummary", () => {
  it("returns the dataset read model", async () => {
    stubJson(dataSummary);

    await expect(getDataSummary()).resolves.toEqual(dataSummary);
    expect(firstCall().url).toBe("http://simopt.test/api/data/summary");
  });

  it("returns label coverage, the story sample, and both outcome fields", async () => {
    const body = {
      ...dataSummary,
      labels: {
        labelAsOf: "2026-02-28T23:59:59.999Z",
        labeledRows: 30_010,
        unknownRows: 0,
        coverage: 1,
      },
      outcomeRows: 20_472,
      outcomeIngest: {
        lastProcessedEventAt: "2026-01-01T00:05:00.000Z",
        processedEventCount: 20_472,
        lastEventId: "oe_last",
        updatedAt: "2026-01-01T00:05:01.000Z",
      },
      outcomeLag: 0,
      ledger: { ...dataSummary.ledger, outcomes: 20_472 },
      stories: [
        {
          transactionId: "txn_story_1",
          occurredAt: "2025-11-30T23:56:00.000Z",
          employeeName: "Ada Lovelace",
          merchantName: "Northwind Software",
          merchantCategory: "software",
          amountCents: 48_000,
          riskOutcome: "bad",
          riskType: "near_cap",
          outcomeSource: "chargeback",
          labelMaturedAt: "2026-02-28T23:56:00.000Z",
          riskScore: 71,
        },
      ],
    };
    stubJson(body);

    const summary = await getDataSummary();
    expect(summary.labels?.coverage).toBe(1);
    expect(summary.stories).toHaveLength(1);
    expect(summary.stories[0]?.riskOutcome).toBe("bad");
    expect(summary.outcomeRows).toBe(20_472);
    expect(summary.outcomeIngest.processedEventCount).toBe(20_472);
    expect(summary.outcomeLag).toBe(0);
    expect(summary.ledger.outcomes).toBe(20_472);
  });

  it("keeps an unknown ledger and null lags", async () => {
    const body = {
      ...dataSummary,
      ledger: { status: "unknown", transactions: null, outcomes: null, error: "LEDGER_URL is not set" },
      lag: null,
      outcomeLag: null,
    };
    stubJson(body);

    const summary = await getDataSummary();
    expect(summary.ledger.status).toBe("unknown");
    expect(summary.lag).toBeNull();
    expect(summary.outcomeLag).toBeNull();
  });

  it("throws STORE_UNAVAILABLE on 503", async () => {
    stubJson({ error: { code: "STORE_UNAVAILABLE", message: "analytics store unavailable" } }, 503);

    await expect(getDataSummary()).rejects.toMatchObject({
      code: "HTTP_ERROR",
      status: 503,
      serviceCode: "STORE_UNAVAILABLE",
    });
  });

  it("rejects a body without the dataset read model", async () => {
    stubJson({ dataset: null });
    await expect(getDataSummary()).rejects.toMatchObject({ code: "INVALID_BODY" });
  });

  it("rejects a body without the story sample or the label block", async () => {
    const withoutStories: Record<string, unknown> = { ...dataSummary };
    delete withoutStories.stories;
    stubJson(withoutStories);
    await expect(getDataSummary()).rejects.toMatchObject({ code: "INVALID_BODY" });

    stubJson({ ...dataSummary, labels: "none" });
    await expect(getDataSummary()).rejects.toMatchObject({ code: "INVALID_BODY" });
  });

  it("rejects a body that omits the outcome replica state instead of guessing", async () => {
    for (const field of ["outcomeRows", "outcomeIngest", "outcomeLag"]) {
      const body: Record<string, unknown> = { ...dataSummary };
      delete body[field];
      stubJson(body);
      await expect(getDataSummary(), field).rejects.toMatchObject({ code: "INVALID_BODY" });
    }

    stubJson({ ...dataSummary, ledger: { status: "up", transactions: 0 } });
    await expect(getDataSummary()).rejects.toMatchObject({ code: "INVALID_BODY" });
  });
});

describe("getSimoptHealth", () => {
  it("returns a 503 health body instead of throwing", async () => {
    const body = {
      ok: false,
      service: "simopt",
      version: "0.1.0",
      control: "down",
      analytics: "down",
      queue: "down",
      stores: [],
      error: "control store unavailable",
    };
    stubJson(body, 503);

    await expect(getSimoptHealth()).resolves.toMatchObject({ ok: false, control: "down" });
    expect(firstCall().url).toBe("http://simopt.test/health");
  });

  it("rejects a health body without the ok flag", async () => {
    stubJson({ service: "simopt" });
    await expect(getSimoptHealth()).rejects.toMatchObject({ code: "INVALID_BODY" });
  });
});
