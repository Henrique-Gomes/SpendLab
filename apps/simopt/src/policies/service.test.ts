/**
 * Policy use-case contract.
 *
 * The routes test the HTTP mapping; this suite pins the behavior behind it: the
 * next version number, the config hash, the version name/description, the metrics
 * computed from analytics, and the pure `decideActivation` decision paths.
 *
 * Version metadata is deliberately separate from the configuration: the config
 * hash must not move when the name/description change, and a version create must
 * never write the stable policy name.
 */

import { describe, expect, it } from "vitest";
import { hashConfig } from "@spendlab/domain/hash";
import { defaultPolicyConfig } from "@spendlab/domain/policy";
import { makeFeatureMeta, makeFeatureRow, makePolicyVersion } from "../test-fixtures.js";
import type { AnalyticsReader, OutcomeRow } from "../sim/types.js";
import type { ControlStore } from "./store.js";
import {
  createPolicyService,
  normalizeVersionDescription,
  normalizeVersionName,
} from "./service.js";
import type { PolicyRecord } from "./types.js";

function makeRecord(overrides: Partial<PolicyRecord> = {}): PolicyRecord {
  const version = makePolicyVersion({ config: defaultPolicyConfig });
  return {
    id: "pol_corp_spend",
    name: "Corporate spend policy",
    activeVersionId: version.id,
    activeVersion: version,
    versions: [version],
    createdAt: new Date("2026-01-02T03:04:05.000Z"),
    ...overrides,
  };
}

interface ControlCalls {
  created: unknown[];
  createdActive: unknown[];
  activated: { policyId: string; versionId: string }[];
}

function makeControl(
  overrides: Partial<ControlStore> = {},
): { control: ControlStore; calls: ControlCalls } {
  const calls: ControlCalls = { created: [], createdActive: [], activated: [] };
  const record = makeRecord();
  const control: ControlStore = {
    configured: true,
    async listPolicies() {
      return [record];
    },
    async getPolicy() {
      return record;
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
        name: input.name,
        description: input.description,
        config: input.config,
        configHash: input.configHash,
        metrics: input.metrics,
      });
    },
    async createActivePolicyVersion(input) {
      calls.createdActive.push(input);
      const version = makePolicyVersion({
        id: input.id,
        version: input.version,
        status: "active",
        name: input.name,
        description: input.description,
        config: input.config,
        configHash: input.configHash,
        metrics: input.metrics,
      });
      return {
        version,
        policy: makeRecord({
          activeVersionId: version.id,
          activeVersion: version,
          versions: [version, ...record.versions],
        }),
      };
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

/**
 * The replica the metrics derive from: `txn_bad` carries a chargeback at its
 * maturity, `txn_clean` has no observation and is assumed clean.
 */
const OUTCOMES: OutcomeRow[] = [
  {
    outcomeId: "oe_txn_bad",
    transactionId: "txn_bad",
    source: "chargeback",
    outcome: "bad",
    riskType: "velocity",
    observedAt: new Date("2025-06-01T12:00:00.000Z"),
    amountCents: 1_000,
  },
];

function makeAnalytics(overrides: Partial<AnalyticsReader> = {}): AnalyticsReader {
  const rows = [
    makeFeatureRow({ transactionId: "txn_bad" }),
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
    async loadOutcomeRows() {
      return OUTCOMES;
    },
    async findOutcomeRows(transactionId) {
      return OUTCOMES.filter((outcome) => outcome.transactionId === transactionId);
    },
    async close() {},
    ...overrides,
  };
}

describe("version metadata validation", () => {
  it("trims a version name and accepts the 1 and 80 character boundaries", () => {
    expect(normalizeVersionName("  Tighter cap  ")).toBe("Tighter cap");
    expect(normalizeVersionName("x")).toBe("x");
    expect(normalizeVersionName("n".repeat(80))).toHaveLength(80);
  });

  it.each([
    ["an empty name", ""],
    ["a whitespace-only name", "   \t "],
    ["a name of 81 characters", "n".repeat(81)],
  ])("rejects %s", (_label, name) => {
    expect(() => normalizeVersionName(name)).toThrow("INVALID_VERSION_NAME");
  });

  it("trims an optional description and stores an empty one as null", () => {
    expect(normalizeVersionDescription("  Lower cap.  ")).toBe("Lower cap.");
    expect(normalizeVersionDescription("   ")).toBeNull();
    expect(normalizeVersionDescription(null)).toBeNull();
    expect(normalizeVersionDescription(undefined)).toBeNull();
    expect(normalizeVersionDescription("d".repeat(500))).toHaveLength(500);
  });

  it("rejects a description longer than 500 characters", () => {
    expect(() => normalizeVersionDescription("d".repeat(501))).toThrow(
      "INVALID_VERSION_DESCRIPTION",
    );
  });
});

describe("createPolicyVersion", () => {
  it("creates the next draft with version metadata, the config hash, and metrics", async () => {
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
      name: "  Tighter cap  ",
      description: "  Lowered the per-transaction cap.  ",
    });

    expect(version).toMatchObject({
      id: "pv_test_1",
      policyId: "pol_corp_spend",
      version: 2,
      status: "draft",
      name: "Tighter cap",
      description: "Lowered the per-transaction cap.",
      configHash: hashConfig(defaultPolicyConfig),
    });
    expect(calls.created).toHaveLength(1);
    // Both rows are matured at the label date; the bad label comes from the
    // replica observation of `txn_bad`.
    expect(version.metrics).toMatchObject({
      total: 2,
      allow: 2,
      badApprovals: 1,
      labeled: 2,
      unknown: 0,
    });
  });

  it("stores an omitted description as null and leaves the stable policy name alone", async () => {
    const { control, calls } = makeControl();
    const service = createPolicyService({
      control,
      analytics: makeAnalytics(),
      newVersionId: () => "pv_named",
    });

    const version = await service.createVersion({
      policyId: "pol_corp_spend",
      config: defaultPolicyConfig,
      name: "Named draft",
    });

    expect(version.description).toBeNull();
    const created = calls.created[0] as { name: string; description: string | null; policyId: string };
    expect(created).toMatchObject({
      policyId: "pol_corp_spend",
      name: "Named draft",
      description: null,
    });
    // The store contract has no policy-name write on the version path.
    expect(calls.created).toHaveLength(1);
  });

  it("rejects invalid version metadata before reading the store or analytics", async () => {
    const { control, calls } = makeControl();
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
      service.createVersion({ policyId: "pol_corp_spend", config: defaultPolicyConfig, name: "  " }),
    ).rejects.toThrow("INVALID_VERSION_NAME");
    await expect(
      service.createVersion({
        policyId: "pol_corp_spend",
        config: defaultPolicyConfig,
        name: "Draft",
        description: "d".repeat(501),
      }),
    ).rejects.toThrow("INVALID_VERSION_DESCRIPTION");

    expect(calls.created).toHaveLength(0);
    expect(reads).toBe(0);
  });

  it("rejects an unknown policy before reading analytics", async () => {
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
      service.createVersion({ policyId: "pol_missing", config: defaultPolicyConfig, name: "Draft" }),
    ).rejects.toThrow("POLICY_NOT_FOUND");
    expect(calls.created).toHaveLength(0);
    expect(reads).toBe(0);
  });

  it("validates the configuration", async () => {
    const { control, calls } = makeControl();
    const service = createPolicyService({
      control,
      analytics: makeAnalytics(),
      newVersionId: () => "pv_invalid",
    });

    await expect(
      service.createVersion({
        policyId: "pol_corp_spend",
        config: { ...defaultPolicyConfig, currency: "EUR" } as unknown as typeof defaultPolicyConfig,
        name: "Draft",
      }),
    ).rejects.toBeInstanceOf(Error);
    expect(calls.created).toHaveLength(0);
  });
});

describe("createActiveVersion (Save and Activate)", () => {
  it("creates one version already active, with the same metadata, hash, and metrics", async () => {
    const { control, calls } = makeControl();
    let sequence = 0;
    const service = createPolicyService({
      control,
      analytics: makeAnalytics(),
      newVersionId: () => `pv_active_${++sequence}`,
    });

    const created = await service.createActiveVersion({
      policyId: "pol_corp_spend",
      config: defaultPolicyConfig,
      name: "  Live cap  ",
      description: "  Applied to the live policy.  ",
    });

    expect(created.version).toMatchObject({
      id: "pv_active_1",
      policyId: "pol_corp_spend",
      version: 2,
      status: "active",
      name: "Live cap",
      description: "Applied to the live policy.",
      configHash: hashConfig(defaultPolicyConfig),
    });
    expect(created.version.metrics).toMatchObject({
      total: 2,
      allow: 2,
      badApprovals: 1,
      labeled: 2,
      unknown: 0,
    });
    // The policy points at the new version; the previous active is still in the
    // history with its own data.
    expect(created.policy.activeVersionId).toBe("pv_active_1");
    expect(created.policy.activeVersion?.id).toBe("pv_active_1");
    expect(created.policy.versions.map((version) => version.id)).toContain("pv_baseline");

    // No draft path ran, and the insert carries no status: the store writes
    // `active` itself.
    expect(calls.created).toHaveLength(0);
    expect(calls.createdActive).toHaveLength(1);
    const inserted = calls.createdActive[0] as Record<string, unknown>;
    expect(inserted).toMatchObject({
      id: "pv_active_1",
      policyId: "pol_corp_spend",
      version: 2,
      name: "Live cap",
      description: "Applied to the live policy.",
      configHash: hashConfig(defaultPolicyConfig),
    });
    expect(inserted).not.toHaveProperty("status");
  });

  it("stores an omitted description as null", async () => {
    const { control, calls } = makeControl();
    const service = createPolicyService({
      control,
      analytics: makeAnalytics(),
      newVersionId: () => "pv_live",
    });

    const created = await service.createActiveVersion({
      policyId: "pol_corp_spend",
      config: defaultPolicyConfig,
      name: "Live",
    });

    expect(created.version.description).toBeNull();
    expect((calls.createdActive[0] as { description: string | null }).description).toBeNull();
  });

  it("rejects invalid version metadata before reading the store or analytics", async () => {
    const { control, calls } = makeControl();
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
      service.createActiveVersion({
        policyId: "pol_corp_spend",
        config: defaultPolicyConfig,
        name: "   ",
      }),
    ).rejects.toThrow("INVALID_VERSION_NAME");
    await expect(
      service.createActiveVersion({
        policyId: "pol_corp_spend",
        config: defaultPolicyConfig,
        name: "Live",
        description: "d".repeat(501),
      }),
    ).rejects.toThrow("INVALID_VERSION_DESCRIPTION");

    expect(calls.created).toHaveLength(0);
    expect(calls.createdActive).toHaveLength(0);
    expect(reads).toBe(0);
  });

  it("rejects an unknown policy without creating anything", async () => {
    const { control, calls } = makeControl({
      async getPolicyRef() {
        return null;
      },
    });
    const service = createPolicyService({ control, analytics: makeAnalytics() });

    await expect(
      service.createActiveVersion({
        policyId: "pol_missing",
        config: defaultPolicyConfig,
        name: "Live",
      }),
    ).rejects.toThrow("POLICY_NOT_FOUND");
    expect(calls.createdActive).toHaveLength(0);
    expect(calls.activated).toHaveLength(0);
  });

  it("propagates a store failure without falling back to a draft or activation", async () => {
    const { control, calls } = makeControl({
      async createActivePolicyVersion() {
        throw new Error("transaction failed");
      },
    });
    const service = createPolicyService({ control, analytics: makeAnalytics() });

    await expect(
      service.createActiveVersion({
        policyId: "pol_corp_spend",
        config: defaultPolicyConfig,
        name: "Live",
      }),
    ).rejects.toThrow("transaction failed");
    expect(calls.created).toHaveLength(0);
    expect(calls.activated).toHaveLength(0);
  });

  it("keeps the draft path a draft: createVersion never goes through the active transaction", async () => {
    const { control, calls } = makeControl();
    const service = createPolicyService({
      control,
      analytics: makeAnalytics(),
      newVersionId: () => "pv_draft_only",
    });

    const version = await service.createVersion({
      policyId: "pol_corp_spend",
      config: defaultPolicyConfig,
      name: "Draft only",
    });

    expect(version.status).toBe("draft");
    expect(calls.created).toHaveLength(1);
    expect(calls.createdActive).toHaveLength(0);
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
  it("maps the control record to the data-summary block with version metadata", async () => {
    const { control } = makeControl();
    const service = createPolicyService({ control, analytics: makeAnalytics() });

    expect(await service.activeSummary()).toEqual({
      id: "pol_corp_spend",
      name: "Corporate spend policy",
      activeVersion: {
        id: "pv_baseline",
        version: 1,
        name: "Baseline",
        description: "Baseline policy for corporate spend.",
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
