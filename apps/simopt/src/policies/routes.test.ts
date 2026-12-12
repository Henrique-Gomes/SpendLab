/**
 * Policy route contract (task 4.7).
 *
 * Every pre-split `/api/policies*` handler is exercised through Fastify injection
 * with an injected policy service, so the status codes, the sentinel error codes,
 * and the response shapes are the contract under test — no database is needed.
 * The success payloads are asserted field-for-field; the failures assert the
 * stable `{ error: { code, message, details? } }` envelope.
 */

import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { defaultPolicyConfig, type PolicyConfig } from "@spendlab/domain/policy";
import { registerErrorEnvelope, type ErrorEnvelope } from "../http/errors.js";
import { makePolicyVersion } from "../test-fixtures.js";
import {
  POLICY_ACTIVATE_PATH,
  POLICY_COMPARE_PATH,
  POLICY_PATH,
  POLICY_VERSIONS_PATH,
  POLICY_VERSION_ACTIVATE_PATH,
  POLICIES_PATH,
  registerPolicyRoutes,
} from "./routes.js";
import type { PolicyService } from "./service.js";
import type { PolicyRecord, PolicyVersionRecord } from "./types.js";

const BASELINE = makePolicyVersion({ config: defaultPolicyConfig });

const POLICY: PolicyRecord = {
  id: "pol_corp_spend",
  name: "Corporate spend policy",
  activeVersionId: "pv_baseline",
  activeVersion: BASELINE,
  versions: [BASELINE],
  createdAt: new Date("2026-01-02T03:04:05.000Z"),
};

const DRAFT = makePolicyVersion({
  id: "pv_draft",
  version: 2,
  status: "draft",
  name: "Tighter cap",
  description: "Lowered the per-transaction cap.",
  config: defaultPolicyConfig,
  configHash: "hash-v2",
});

const LIVE = makePolicyVersion({
  id: "pv_live",
  version: 3,
  status: "active",
  name: "Live cap",
  description: "Applied to the live policy.",
  config: defaultPolicyConfig,
  configHash: "hash-v3",
});

/** The policy after Save and Activate: the new version active, the old one archived. */
const LIVE_POLICY: PolicyRecord = {
  ...POLICY,
  activeVersionId: LIVE.id,
  activeVersion: LIVE,
  versions: [LIVE, { ...BASELINE, status: "archived" }, DRAFT],
};

const TIGHTER: PolicyConfig = {
  ...defaultPolicyConfig,
  limits: { ...defaultPolicyConfig.limits, perTransactionCents: 25_000 },
};

const apps: FastifyInstance[] = [];

function makeService(overrides: Partial<PolicyService> = {}): PolicyService {
  return {
    configured: true,
    analyticsConfigured: true,
    async list(): Promise<PolicyRecord[]> {
      return [POLICY];
    },
    async get(id: string): Promise<PolicyRecord | null> {
      return id === POLICY.id ? POLICY : null;
    },
    async getVersion(): Promise<null> {
      return null;
    },
    async activeSummary() {
      return null;
    },
    async createVersion(): Promise<PolicyVersionRecord> {
      return DRAFT;
    },
    async createActiveVersion() {
      return { version: LIVE, policy: LIVE_POLICY };
    },
    async activate(): Promise<PolicyRecord> {
      return { ...POLICY, activeVersionId: DRAFT.id, activeVersion: DRAFT };
    },
    async compare() {
      return {
        from: makePolicyVersion({ id: "pv_baseline", version: 1, config: defaultPolicyConfig }),
        to: makePolicyVersion({ id: "pv_tighter", version: 2, config: TIGHTER }),
      };
    },
    ...overrides,
  };
}

function buildApp(policies = makeService()): FastifyInstance {
  const app = Fastify({ logger: false });
  registerErrorEnvelope(app);
  registerPolicyRoutes(app, { policies });
  apps.push(app);
  return app;
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe("GET /api/policies", () => {
  it("returns the policies with their active version and newest-first history", async () => {
    const response = await buildApp().inject({ method: "GET", url: POLICIES_PATH });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { policies: PolicyRecord[] };
    expect(body.policies).toHaveLength(1);
    expect(body.policies[0]).toMatchObject({
      id: "pol_corp_spend",
      name: "Corporate spend policy",
      activeVersionId: "pv_baseline",
      activeVersion: {
        id: "pv_baseline",
        version: 1,
        name: "Baseline",
        description: "Baseline policy for corporate spend.",
        status: "active",
      },
      versions: [{ id: "pv_baseline", version: 1, name: "Baseline" }],
    });
    expect(body.policies[0]).not.toHaveProperty("description");
  });

  it("returns 500 POLICIES_FAILED for an unexpected failure", async () => {
    const app = buildApp(
      makeService({
        async list() {
          throw new Error("control read failed");
        },
      }),
    );

    const response = await app.inject({ method: "GET", url: POLICIES_PATH });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: { code: "POLICIES_FAILED", message: "control read failed" },
    } satisfies ErrorEnvelope);
  });

  it("returns 503 when the control store is not configured", async () => {
    const response = await buildApp(makeService({ configured: false })).inject({
      method: "GET",
      url: POLICIES_PATH,
    });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      error: {
        code: "STORE_UNAVAILABLE",
        message: "control store unavailable: CONTROL_DATABASE_URL is not set",
      },
    } satisfies ErrorEnvelope);
  });
});

describe("GET /api/policies/:id", () => {
  it("returns the policy", async () => {
    const response = await buildApp().inject({ method: "GET", url: "/api/policies/pol_corp_spend" });

    expect(response.statusCode).toBe(200);
    expect((response.json() as { policy: PolicyRecord }).policy.id).toBe("pol_corp_spend");
  });

  it("returns 404 POLICY_NOT_FOUND for an unknown policy", async () => {
    const response = await buildApp().inject({ method: "GET", url: "/api/policies/pol_unknown" });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: { code: "POLICY_NOT_FOUND", message: "Policy not found" },
    } satisfies ErrorEnvelope);
  });

  it("returns 500 POLICY_READ_FAILED for an unexpected failure", async () => {
    const app = buildApp(
      makeService({
        async get() {
          throw new Error("boom");
        },
      }),
    );

    const response = await app.inject({ method: "GET", url: "/api/policies/pol_corp_spend" });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: { code: "POLICY_READ_FAILED", message: "boom" },
    } satisfies ErrorEnvelope);
  });
});

describe("POST /api/policies/:id/versions", () => {
  const url = "/api/policies/pol_corp_spend/versions";

  it("creates a named draft and returns 201 with the stored version and metadata", async () => {
    let received:
      | { policyId: string; config: PolicyConfig; name: string; description?: string | null }
      | undefined;
    const app = buildApp(
      makeService({
        async createVersion(params) {
          received = params;
          return DRAFT;
        },
      }),
    );

    const response = await app.inject({
      method: "POST",
      url,
      payload: {
        config: defaultPolicyConfig,
        name: "  Tighter cap  ",
        description: "Lowered the per-transaction cap.",
      },
    });

    expect(response.statusCode).toBe(201);
    expect((response.json() as { version: PolicyVersionRecord }).version).toMatchObject({
      id: "pv_draft",
      version: 2,
      status: "draft",
      name: "Tighter cap",
      description: "Lowered the per-transaction cap.",
      configHash: "hash-v2",
    });
    expect(received).toMatchObject({
      policyId: "pol_corp_spend",
      name: "Tighter cap",
      description: "Lowered the per-transaction cap.",
    });
  });

  it("accepts an omitted description and an 80-character name", async () => {
    let received: { name: string; description?: string | null } | undefined;
    const app = buildApp(
      makeService({
        async createVersion(params) {
          received = params;
          return DRAFT;
        },
      }),
    );

    const response = await app.inject({
      method: "POST",
      url,
      payload: { config: defaultPolicyConfig, name: "n".repeat(80) },
    });

    expect(response.statusCode).toBe(201);
    expect(received).toEqual({
      policyId: "pol_corp_spend",
      config: defaultPolicyConfig,
      name: "n".repeat(80),
      description: undefined,
    });
  });

  it.each([
    ["a missing version name", { config: defaultPolicyConfig }],
    ["an empty version name", { config: defaultPolicyConfig, name: "" }],
    ["a whitespace-only version name", { config: defaultPolicyConfig, name: "   " }],
    ["an 81-character version name", { config: defaultPolicyConfig, name: "n".repeat(81) }],
    [
      "a 501-character version description",
      { config: defaultPolicyConfig, name: "Draft", description: "d".repeat(501) },
    ],
  ])("returns 400 INVALID_PAYLOAD for %s and creates nothing", async (_label, payload) => {
    let calls = 0;
    const app = buildApp(
      makeService({
        async createVersion() {
          calls += 1;
          return DRAFT;
        },
      }),
    );

    const response = await app.inject({ method: "POST", url, payload });

    expect(response.statusCode).toBe(400);
    const body = response.json() as ErrorEnvelope;
    expect(body.error.code).toBe("INVALID_PAYLOAD");
    expect(body.error.message).toBe("Request validation failed");
    expect(Array.isArray(body.error.details)).toBe(true);
    expect(calls).toBe(0);
  });

  it("returns 400 INVALID_PAYLOAD for an invalid configuration and creates nothing", async () => {
    let calls = 0;
    const app = buildApp(
      makeService({
        async createVersion() {
          calls += 1;
          return DRAFT;
        },
      }),
    );

    const response = await app.inject({
      method: "POST",
      url,
      payload: {
        config: {
          ...defaultPolicyConfig,
          limits: { ...defaultPolicyConfig.limits, perTransactionCents: 1 },
        },
        name: "Tighter cap",
      },
    });

    expect(response.statusCode).toBe(400);
    const body = response.json() as ErrorEnvelope;
    expect(body.error.code).toBe("INVALID_PAYLOAD");
    expect(body.error.message).toBe("Request validation failed");
    expect(Array.isArray(body.error.details)).toBe(true);
    expect(calls).toBe(0);
  });

  it("returns 400 INVALID_PAYLOAD for a non-JSON body", async () => {
    const response = await buildApp().inject({
      method: "POST",
      url,
      headers: { "content-type": "application/json" },
      payload: "{",
    });

    expect(response.statusCode).toBe(400);
    const body = response.json() as ErrorEnvelope;
    expect(body.error.code).toBe("INVALID_PAYLOAD");
  });

  it("returns 404 POLICY_NOT_FOUND for an unknown policy", async () => {
    const app = buildApp(
      makeService({
        async createVersion() {
          throw new Error("POLICY_NOT_FOUND");
        },
      }),
    );

    const response = await app.inject({
      method: "POST",
      url,
      payload: { config: defaultPolicyConfig, name: "Draft" },
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: { code: "POLICY_NOT_FOUND", message: "Policy not found" },
    } satisfies ErrorEnvelope);
  });

  it("returns 500 VERSION_CREATE_FAILED for an unexpected failure", async () => {
    const app = buildApp(
      makeService({
        async createVersion() {
          throw new Error("metrics failed");
        },
      }),
    );

    const response = await app.inject({
      method: "POST",
      url,
      payload: { config: defaultPolicyConfig, name: "Draft" },
    });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: { code: "VERSION_CREATE_FAILED", message: "metrics failed" },
    } satisfies ErrorEnvelope);
  });

  it("returns 503 when the analytics store needed for metrics is not configured", async () => {
    const response = await buildApp(makeService({ analyticsConfigured: false })).inject({
      method: "POST",
      url,
      payload: { config: defaultPolicyConfig, name: "Draft" },
    });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      error: {
        code: "STORE_UNAVAILABLE",
        message: "analytics store unavailable: CLICKHOUSE_URL is not set",
      },
    } satisfies ErrorEnvelope);
  });
});

describe("POST /api/policies/:id/versions/activate", () => {
  const url = "/api/policies/pol_corp_spend/versions/activate";

  type CreateParams = {
    policyId: string;
    config: PolicyConfig;
    name: string;
    description?: string | null;
  };

  it("creates one active version and returns 201 with the version and the policy", async () => {
    let received: CreateParams | undefined;
    const app = buildApp(
      makeService({
        async createActiveVersion(params) {
          received = params;
          return { version: LIVE, policy: LIVE_POLICY };
        },
      }),
    );

    const response = await app.inject({
      method: "POST",
      url,
      payload: {
        config: defaultPolicyConfig,
        name: "  Live cap  ",
        description: "Applied to the live policy.",
      },
    });

    expect(response.statusCode).toBe(201);
    const body = response.json() as { version: PolicyVersionRecord; policy: PolicyRecord };
    expect(body.version).toMatchObject({
      id: "pv_live",
      policyId: "pol_corp_spend",
      version: 3,
      status: "active",
      name: "Live cap",
      description: "Applied to the live policy.",
      configHash: "hash-v3",
    });
    // The response carries the policy the pointer moved on: exactly one active
    // version, and it is the one just created; the previous active is archived.
    expect(body.policy.activeVersionId).toBe("pv_live");
    expect(body.policy.activeVersion?.id).toBe("pv_live");
    expect(body.policy.versions.filter((version) => version.status === "active").map((v) => v.id)).toEqual([
      "pv_live",
    ]);
    expect(body.policy.versions.find((version) => version.id === "pv_baseline")?.status).toBe(
      "archived",
    );
    expect(received).toMatchObject({
      policyId: "pol_corp_spend",
      config: defaultPolicyConfig,
      name: "Live cap",
      description: "Applied to the live policy.",
    });
  });

  it("accepts an explicit null description like the service's metadata contract", async () => {
    let received: CreateParams | undefined;
    const app = buildApp(
      makeService({
        async createActiveVersion(params) {
          received = params;
          return { version: LIVE, policy: LIVE_POLICY };
        },
      }),
    );

    const response = await app.inject({
      method: "POST",
      url,
      payload: { config: defaultPolicyConfig, name: "Live cap", description: null },
    });

    expect(response.statusCode).toBe(201);
    expect(received?.description).toBeNull();
  });

  it.each([
    ["a missing version name", { config: defaultPolicyConfig }],
    ["an empty version name", { config: defaultPolicyConfig, name: "" }],
    ["a whitespace-only version name", { config: defaultPolicyConfig, name: "   " }],
    ["an 81-character version name", { config: defaultPolicyConfig, name: "n".repeat(81) }],
    [
      "a 501-character version description",
      { config: defaultPolicyConfig, name: "Live", description: "d".repeat(501) },
    ],
  ])("returns 400 INVALID_PAYLOAD for %s and creates nothing", async (_label, payload) => {
    let calls = 0;
    const app = buildApp(
      makeService({
        async createActiveVersion() {
          calls += 1;
          return { version: LIVE, policy: LIVE_POLICY };
        },
      }),
    );

    const response = await app.inject({ method: "POST", url, payload });

    expect(response.statusCode).toBe(400);
    const body = response.json() as ErrorEnvelope;
    expect(body.error.code).toBe("INVALID_PAYLOAD");
    expect(body.error.message).toBe("Request validation failed");
    expect(Array.isArray(body.error.details)).toBe(true);
    expect(calls).toBe(0);
  });

  it("returns 400 INVALID_PAYLOAD for an invalid configuration and creates nothing", async () => {
    let calls = 0;
    const app = buildApp(
      makeService({
        async createActiveVersion() {
          calls += 1;
          return { version: LIVE, policy: LIVE_POLICY };
        },
      }),
    );

    const response = await app.inject({
      method: "POST",
      url,
      payload: {
        config: {
          ...defaultPolicyConfig,
          limits: { ...defaultPolicyConfig.limits, perTransactionCents: 1 },
        },
        name: "Live cap",
      },
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as ErrorEnvelope).error.code).toBe("INVALID_PAYLOAD");
    expect(calls).toBe(0);
  });

  it("returns 400 INVALID_PAYLOAD for a non-JSON body", async () => {
    const response = await buildApp().inject({
      method: "POST",
      url,
      headers: { "content-type": "application/json" },
      payload: "{",
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as ErrorEnvelope).error.code).toBe("INVALID_PAYLOAD");
  });

  it("returns 404 POLICY_NOT_FOUND for an unknown policy", async () => {
    const app = buildApp(
      makeService({
        async createActiveVersion() {
          throw new Error("POLICY_NOT_FOUND");
        },
      }),
    );

    const response = await app.inject({
      method: "POST",
      url,
      payload: { config: defaultPolicyConfig, name: "Live" },
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: { code: "POLICY_NOT_FOUND", message: "Policy not found" },
    } satisfies ErrorEnvelope);
  });

  it("maps a service-level metadata rejection to the same 400 envelope", async () => {
    const app = buildApp(
      makeService({
        async createActiveVersion() {
          throw new Error("INVALID_VERSION_NAME");
        },
      }),
    );

    const response = await app.inject({
      method: "POST",
      url,
      payload: { config: defaultPolicyConfig, name: "Live" },
    });

    expect(response.statusCode).toBe(400);
    const body = response.json() as ErrorEnvelope;
    expect(body.error.code).toBe("INVALID_PAYLOAD");
    expect(body.error.details).toEqual([
      expect.objectContaining({ path: ["name"] }),
    ]);
  });

  it("returns 500 VERSION_ACTIVATE_FAILED for a store failure", async () => {
    const app = buildApp(
      makeService({
        async createActiveVersion() {
          throw new Error("transaction failed");
        },
      }),
    );

    const response = await app.inject({
      method: "POST",
      url,
      payload: { config: defaultPolicyConfig, name: "Live" },
    });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: { code: "VERSION_ACTIVATE_FAILED", message: "transaction failed" },
    } satisfies ErrorEnvelope);
  });

  it("returns 503 when the control store is not configured", async () => {
    const response = await buildApp(makeService({ configured: false })).inject({
      method: "POST",
      url,
      payload: { config: defaultPolicyConfig, name: "Live" },
    });

    expect(response.statusCode).toBe(503);
    expect((response.json() as ErrorEnvelope).error.code).toBe("STORE_UNAVAILABLE");
  });

  it("returns 503 when the analytics store needed for metrics is not configured", async () => {
    const response = await buildApp(makeService({ analyticsConfigured: false })).inject({
      method: "POST",
      url,
      payload: { config: defaultPolicyConfig, name: "Live" },
    });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      error: {
        code: "STORE_UNAVAILABLE",
        message: "analytics store unavailable: CLICKHOUSE_URL is not set",
      },
    } satisfies ErrorEnvelope);
  });

  it("leaves the draft route a draft: the same body creates no active version there", async () => {
    let activeCalls = 0;
    const app = buildApp(
      makeService({
        async createVersion() {
          return DRAFT;
        },
        async createActiveVersion() {
          activeCalls += 1;
          return { version: LIVE, policy: LIVE_POLICY };
        },
      }),
    );

    const response = await app.inject({
      method: "POST",
      url: "/api/policies/pol_corp_spend/versions",
      payload: { config: defaultPolicyConfig, name: "Draft" },
    });

    expect(response.statusCode).toBe(201);
    const body = response.json() as { version: PolicyVersionRecord; policy?: unknown };
    expect(body.version.status).toBe("draft");
    expect(body).not.toHaveProperty("policy");
    expect(activeCalls).toBe(0);
  });
});

describe("POST /api/policies/:id/activate", () => {
  const url = "/api/policies/pol_corp_spend/activate";

  it("activates the draft and returns the updated policy", async () => {
    let received: { policyId: string; versionId: string } | undefined;
    const app = buildApp(
      makeService({
        async activate(policyId, versionId) {
          received = { policyId, versionId };
          return { ...POLICY, activeVersionId: versionId, activeVersion: DRAFT };
        },
      }),
    );

    const response = await app.inject({ method: "POST", url, payload: { versionId: "pv_draft" } });

    expect(response.statusCode).toBe(200);
    expect((response.json() as { policy: PolicyRecord }).policy.activeVersionId).toBe("pv_draft");
    expect(received).toEqual({ policyId: "pol_corp_spend", versionId: "pv_draft" });
  });

  it("returns 400 INVALID_PAYLOAD when versionId is missing", async () => {
    const response = await buildApp().inject({ method: "POST", url, payload: {} });

    expect(response.statusCode).toBe(400);
    expect((response.json() as ErrorEnvelope).error.code).toBe("INVALID_PAYLOAD");
  });

  it.each([
    ["POLICY_NOT_FOUND", 404],
    ["POLICY_VERSION_NOT_FOUND", 404],
    ["VERSION_NOT_IN_POLICY", 400],
    ["VERSION_NOT_ACTIVATABLE", 400],
  ] as const)("maps %s to %i", async (code, status) => {
    const app = buildApp(
      makeService({
        async activate() {
          throw new Error(code);
        },
      }),
    );

    const response = await app.inject({ method: "POST", url, payload: { versionId: "pv_x" } });

    expect(response.statusCode).toBe(status);
    expect((response.json() as ErrorEnvelope).error.code).toBe(code);
  });

  it("returns 500 ACTIVATION_FAILED for an unexpected failure", async () => {
    const app = buildApp(
      makeService({
        async activate() {
          throw new Error("transaction failed");
        },
      }),
    );

    const response = await app.inject({ method: "POST", url, payload: { versionId: "pv_x" } });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: { code: "ACTIVATION_FAILED", message: "transaction failed" },
    } satisfies ErrorEnvelope);
  });
});

describe("GET /api/policies/:id/compare", () => {
  it("returns the two versions and the structural diffs", async () => {
    const response = await buildApp().inject({
      method: "GET",
      url: "/api/policies/pol_corp_spend/compare?from=1&to=2",
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      from: { id: string; version: number; name: string; description: string | null };
      to: { id: string; version: number; name: string; description: string | null };
      diffs: { path: string; before: unknown; after: unknown; direction: string }[];
    };
    expect(body.from).toMatchObject({
      id: "pv_baseline",
      version: 1,
      name: "Baseline",
      description: "Baseline policy for corporate spend.",
    });
    expect(body.to).toMatchObject({ id: "pv_tighter", version: 2, name: "Baseline" });
    expect(body.diffs).toContainEqual(
      expect.objectContaining({
        path: "limits.perTransactionCents",
        before: 50_000,
        after: 25_000,
        direction: "tighter",
      }),
    );
  });

  it("returns 400 INVALID_QUERY for a non-numeric version", async () => {
    const response = await buildApp().inject({
      method: "GET",
      url: "/api/policies/pol_corp_spend/compare?from=abc&to=2",
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      error: { code: "INVALID_QUERY", message: "from and to version numbers are required" },
    } satisfies ErrorEnvelope);
  });

  it("returns 404 POLICY_VERSION_NOT_FOUND for an unknown version (including a missing query)", async () => {
    const app = buildApp(
      makeService({
        async compare() {
          throw new Error("POLICY_VERSION_NOT_FOUND");
        },
      }),
    );

    const missing = await app.inject({
      method: "GET",
      url: "/api/policies/pol_corp_spend/compare",
    });
    expect(missing.statusCode).toBe(404);
    expect((missing.json() as ErrorEnvelope).error.code).toBe("POLICY_VERSION_NOT_FOUND");

    const unknown = await app.inject({
      method: "GET",
      url: "/api/policies/pol_corp_spend/compare?from=1&to=9",
    });
    expect(unknown.statusCode).toBe(404);
  });

  it("returns 500 COMPARE_FAILED for an unexpected failure", async () => {
    const app = buildApp(
      makeService({
        async compare() {
          throw new Error("boom");
        },
      }),
    );

    const response = await app.inject({
      method: "GET",
      url: "/api/policies/pol_corp_spend/compare?from=1&to=2",
    });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: { code: "COMPARE_FAILED", message: "boom" },
    } satisfies ErrorEnvelope);
  });
});

describe("policy-level rename is gone", () => {
  it("does not register PATCH /api/policies/:id", async () => {
    const response = await buildApp().inject({
      method: "PATCH",
      url: "/api/policies/pol_corp_spend",
      payload: { name: "Renamed" },
    });

    expect(response.statusCode).toBe(404);
  });
});

describe("route constants", () => {
  it("match the pre-split paths", () => {
    expect(POLICIES_PATH).toBe("/api/policies");
    expect(POLICY_PATH).toBe("/api/policies/:id");
    expect(POLICY_VERSIONS_PATH).toBe("/api/policies/:id/versions");
    expect(POLICY_VERSION_ACTIVATE_PATH).toBe("/api/policies/:id/versions/activate");
    expect(POLICY_ACTIVATE_PATH).toBe("/api/policies/:id/activate");
    expect(POLICY_COMPARE_PATH).toBe("/api/policies/:id/compare");
  });
});
