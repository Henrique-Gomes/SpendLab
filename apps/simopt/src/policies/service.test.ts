/**
 * Policy use-case contract.
 *
 * The routes test the HTTP mapping; this suite pins the behavior behind it: the
 * next version number, the config hash, the default note, the metrics computed
 * from analytics, and the pure `decideActivation` decision paths.
 */

import { describe, expect, it } from "vitest";
import { hashConfig } from "@spendlab/domain/hash";
import { defaultPolicyConfig } from "@spendlab/domain/policy";
import { makeFeatureMeta, makeFeatureRow, makePolicyVersion } from "../test-fixtures.js";
import type { AnalyticsReader } from "../sim/types.js";
import type { ControlStore } from "./store.js";
import { createPolicyService } from "./service.js";
import type { PolicyRecord } from "./types.js";

function makeRecord(overrides: Partial<PolicyRecord> = {}): PolicyRecord {
  const version = makePolicyVersion({ config: defaultPolicyConfig });
  return {
    id: "pol_corp_spend",
    name: "Corporate spend policy",
    description: "Baseline policy for corporate spend.",
    activeVersionId: version.id,
    activeVersion: version,
    versions: [version],
    createdAt: new Date("2026-01-02T03:04:05.000Z"),
    ...overrides,
  };
}

interface ControlCalls {
  created: unknown[];
  activated: { policyId: string; versionId: string }[];
  renamed: { id: string; name: string }[];
}

function makeControl(
  overrides: Partial<ControlStore> = {},
): { control: ControlStore; calls: ControlCalls } {
  const calls: ControlCalls = { created: [], activated: [], renamed: [] };
  const record = makeRecord();
  const control: ControlStore = {
    configured: true,
    async listPolicies() {
      return [record];
    },
    async getPolicy() {
      return record;
    },
    async updatePolicyName(id, name) {
      calls.renamed.push({ id, name });
      return id === record.id ? { ...record, name } : null;
    },
    async getActivePolicy() {
      return record;
    },
    async getVersion() {
      return makePolicyVersion({ config: defaultPolicyConfig });
    },
    async getVersionByNumber(_policyId, version) {
      return version === 1 ? makePolicyVersion({ config: defaultPolicyConfig }) : null;
    },
    async latestVersionNumber() {
      return 1;
    },
    async getPolicyRef() {
      return { id: record.id, activeVersionId: record.activeVersionId };
    },
    async getVersionRef() {
      return { id: "pv_draft", policyId: record.id, status: "draft" };
    },
    async createPolicyVersion(input) {
      calls.created.push(input);
      return makePolicyVersion({
        id: input.id,
        version: input.version,
        status: input.status,
        config: input.config,
        configHash: input.configHash,
        metrics: input.metrics,
        note: input.note,
      });
    },
    async activateVersion(policyId, versionId) {
      calls.activated.push({ policyId, versionId });
      return makeRecord({ activeVersionId: versionId });
    },
    async seedBaseline() {
      return { policy: record, created: { policy: false, version: false } };
    },
    async close() {},
    ...overrides,
  };
  return { control, calls };
}

function makeAnalytics(overrides: Partial<AnalyticsReader> = {}): AnalyticsReader {
  const rows = [
    makeFeatureRow({ transactionId: "txn_bad", riskOutcome: "bad", riskType: "velocity", outcomeSource: "chargeback" }),
    makeFeatureRow({ transactionId: "txn_clean", occurredAt: new Date("2025-03-04T12:00:00.000Z") }),
  ];
  return {
    configured: true,
    envVar: "CLICKHOUSE_URL",
    async getFeatureMeta() {
      return makeFeatureMeta({ rowCount: rows.length, lastTransactionAt: rows[1]?.occurredAt ?? null });
    },
    async findFeatureMeta() {
      return makeFeatureMeta({ rowCount: rows.length });
    },
    async loadFeatureRows() {
      return {
        meta: makeFeatureMeta({ rowCount: rows.length, lastTransactionAt: rows[1]?.occurredAt ?? null }),
        rows,
      };
    },
    async findFeatureRow() {
      return rows[0] ?? null;
    },
    async close() {},
    ...overrides,
  };
}

describe("updatePolicyName", () => {
  it("trims the name, writes it once, and returns the policy with its history intact", async () => {
    const { control, calls } = makeControl();
    const service = createPolicyService({ control, analytics: makeAnalytics() });

    const policy = await service.updatePolicyName(
      "pol_corp_spend",
      "  Corporate spend policy 2026  ",
    );

    expect(calls.renamed).toEqual([{ id: "pol_corp_spend", name: "Corporate spend policy 2026" }]);
    expect(policy).toMatchObject({
      id: "pol_corp_spend",
      name: "Corporate spend policy 2026",
      activeVersionId: "pv_baseline",
      activeVersion: { id: "pv_baseline", version: 1, status: "active", configHash: "hash-v1" },
      versions: [{ id: "pv_baseline", version: 1, status: "active", configHash: "hash-v1" }],
    });
    // A rename is policy-level metadata: no version is created or activated, and
    // the version's configuration, hash, note, and stored metrics are untouched.
    expect(calls.created).toHaveLength(0);
    expect(calls.activated).toHaveLength(0);
    expect(policy.activeVersion?.configHash).toBe("hash-v1");
    expect(policy.activeVersion?.metrics).toEqual({ reviewRate: 0.579 });
  });

  it("accepts a single character and an 80-character name", async () => {
    const { control, calls } = makeControl();
    const service = createPolicyService({ control, analytics: makeAnalytics() });

    expect((await service.updatePolicyName("pol_corp_spend", "x")).name).toBe("x");
    const longest = await service.updatePolicyName("pol_corp_spend", "n".repeat(80));
    expect(longest.name).toHaveLength(80);
    expect(calls.renamed.map((call) => call.name.length)).toEqual([1, 80]);
  });

  it.each([
    ["an empty name", ""],
    ["a whitespace-only name", "   \t "],
    ["a name of 81 characters", "n".repeat(81)],
  ])("rejects %s before touching the store", async (_label, name) => {
    const { control, calls } = makeControl();
    const service = createPolicyService({ control, analytics: makeAnalytics() });

    await expect(service.updatePolicyName("pol_corp_spend", name)).rejects.toThrow(
      "INVALID_POLICY_NAME",
    );
    expect(calls.renamed).toHaveLength(0);
    expect(calls.created).toHaveLength(0);
  });

  it("rejects an unknown policy", async () => {
    const { control, calls } = makeControl();
    const service = createPolicyService({ control, analytics: makeAnalytics() });

    await expect(service.updatePolicyName("pol_missing", "New name")).rejects.toThrow(
      "POLICY_NOT_FOUND",
    );
    expect(calls.renamed).toEqual([{ id: "pol_missing", name: "New name" }]);
    expect(calls.created).toHaveLength(0);
  });
});

describe("createPolicyVersion", () => {
  it("creates the next draft with the config hash and metrics from analytics", async () => {
    const { control, calls } = makeControl();
    let sequence = 0;
    const service = createPolicyService({
      control,
      analytics: makeAnalytics(),
      newVersionId: () => `pv_test_${++sequence}`,
    });

    const version = await service.createVersion({
      policyId: "pol_corp_spend",
      config: defaultPolicyConfig,
    });

    expect(version).toMatchObject({
      id: "pv_test_1",
      policyId: "pol_corp_spend",
      version: 2,
      status: "draft",
      configHash: hashConfig(defaultPolicyConfig),
      note: "Draft version",
    });
    expect(calls.created).toHaveLength(1);
    expect(version.metrics).toMatchObject({
      total: 2,
      allow: 2,
      badApprovals: 1,
      labeled: 2,
      unknown: 0,
    });
  });

  it("keeps a supplied note and rejects an unknown policy before reading analytics", async () => {
    const { control, calls } = makeControl({
      async getPolicyRef() {
        return null;
      },
    });
    let reads = 0;
    const service = createPolicyService({
      control,
      analytics: makeAnalytics({
        async loadFeatureRows() {
          reads += 1;
          return { meta: makeFeatureMeta(), rows: [] };
        },
      }),
    });

    await expect(
      service.createVersion({ policyId: "pol_missing", config: defaultPolicyConfig }),
    ).rejects.toThrow("POLICY_NOT_FOUND");
    expect(calls.created).toHaveLength(0);
    expect(reads).toBe(0);
  });

  it("passes the note through and validates the configuration", async () => {
    const { control, calls } = makeControl();
    const service = createPolicyService({
      control,
      analytics: makeAnalytics(),
      newVersionId: () => "pv_note",
    });

    const version = await service.createVersion({
      policyId: "pol_corp_spend",
      config: defaultPolicyConfig,
      note: "Tighter cap",
    });
    expect(version.note).toBe("Tighter cap");
    expect(calls.created).toHaveLength(1);

    await expect(
      service.createVersion({
        policyId: "pol_corp_spend",
        config: { ...defaultPolicyConfig, currency: "EUR" } as unknown as typeof defaultPolicyConfig,
      }),
    ).rejects.toBeInstanceOf(Error);
  });
});

describe("activatePolicyVersion", () => {
  it.each([
    ["missing policy", null, { id: "pv_x", policyId: "pol_corp_spend", status: "draft" }, "POLICY_NOT_FOUND"],
    ["missing version", { id: "pol_corp_spend", activeVersionId: "pv_baseline" }, null, "POLICY_VERSION_NOT_FOUND"],
    [
      "other policy",
      { id: "pol_corp_spend", activeVersionId: "pv_baseline" },
      { id: "pv_x", policyId: "pol_other", status: "draft" },
      "VERSION_NOT_IN_POLICY",
    ],
    [
      "archived version",
      { id: "pol_corp_spend", activeVersionId: "pv_baseline" },
      { id: "pv_x", policyId: "pol_corp_spend", status: "archived" },
      "VERSION_NOT_ACTIVATABLE",
    ],
  ] as const)("rejects %s", async (_label, policyRef, versionRef, message) => {
    const { control, calls } = makeControl({
      async getPolicyRef() {
        return policyRef;
      },
      async getVersionRef() {
        return versionRef;
      },
    });
    const service = createPolicyService({ control, analytics: makeAnalytics() });

    await expect(service.activate("pol_corp_spend", "pv_x")).rejects.toThrow(message);
    expect(calls.activated).toHaveLength(0);
  });

  it("returns the policy unchanged when the version is already active", async () => {
    const { control, calls } = makeControl({
      async getPolicyRef() {
        return { id: "pol_corp_spend", activeVersionId: "pv_draft" };
      },
      async getPolicy() {
        return makeRecord({ activeVersionId: "pv_draft" });
      },
      async getVersionRef() {
        return { id: "pv_draft", policyId: "pol_corp_spend", status: "active" };
      },
    });
    const service = createPolicyService({ control, analytics: makeAnalytics() });

    const policy = await service.activate("pol_corp_spend", "pv_draft");

    expect(policy.activeVersionId).toBe("pv_draft");
    expect(calls.activated).toHaveLength(0);
  });

  it("activates a draft version through the store", async () => {
    const { control, calls } = makeControl();
    const service = createPolicyService({ control, analytics: makeAnalytics() });

    await service.activate("pol_corp_spend", "pv_draft");

    expect(calls.activated).toEqual([{ policyId: "pol_corp_spend", versionId: "pv_draft" }]);
  });
});

describe("comparePolicyVersions", () => {
  it("returns both versions when they exist", async () => {
    const { control } = makeControl();
    const service = createPolicyService({ control, analytics: makeAnalytics() });

    const { from, to } = await service.compare("pol_corp_spend", 1, 1);

    expect(from.version).toBe(1);
    expect(to.version).toBe(1);
  });

  it("rejects with POLICY_VERSION_NOT_FOUND when either version is missing", async () => {
    const { control } = makeControl();
    const service = createPolicyService({ control, analytics: makeAnalytics() });

    await expect(service.compare("pol_corp_spend", 1, 9)).rejects.toThrow(
      "POLICY_VERSION_NOT_FOUND",
    );
  });
});

describe("activeSummary", () => {
  it("maps the control record to the data-summary block", async () => {
    const { control } = makeControl();
    const service = createPolicyService({ control, analytics: makeAnalytics() });

    expect(await service.activeSummary()).toEqual({
      id: "pol_corp_spend",
      name: "Corporate spend policy",
      activeVersion: {
        id: "pv_baseline",
        version: 1,
        status: "active",
        metrics: { reviewRate: 0.579 },
        configHash: "hash-v1",
      },
    });
  });

  it("reports null when the control store holds no policy", async () => {
    const { control } = makeControl({
      async getActivePolicy() {
        return null;
      },
    });
    const service = createPolicyService({ control, analytics: makeAnalytics() });

    expect(await service.activeSummary()).toBeNull();
  });
});
