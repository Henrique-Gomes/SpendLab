/**
 * Deterministic baseline policy seed contract.
 *
 * The command must compute the baseline metrics from the drained analytics rows
 * and write the documented policy/version/pointer once; it must never fabricate
 * metrics without rows, and a re-run must verify instead of rewriting.
 */

import { describe, expect, it } from "vitest";
import { hashConfig } from "@spendlab/domain/hash";
import { defaultPolicyConfig } from "@spendlab/domain/policy";
import { makeFeatureMeta, makeFeatureRow, makePolicyVersion } from "../test-fixtures.js";
import type { AnalyticsReader, OutcomeRow } from "../sim/types.js";
import type { BaselineSeedInput, ControlStore } from "../policies/store.js";
import type { PolicyRecord } from "../policies/types.js";
import {
  BASELINE_POLICY_ID,
  BASELINE_POLICY_NAME,
  BASELINE_VERSION_DESCRIPTION,
  BASELINE_VERSION_ID,
  BASELINE_VERSION_NAME,
  BASELINE_VERSION_NUMBER,
  seedBaselinePolicy,
} from "./control-policy.js";

/**
 * The replica the metrics derive from: `txn_bad` carries a chargeback at its
 * maturity; `txn_clean` has no observation and is assumed clean.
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

function makeAnalytics(rows = [makeFeatureRow({ transactionId: "txn_1" })]): AnalyticsReader {
  const meta = makeFeatureMeta({ rowCount: rows.length });
  return {
    configured: true,
    envVar: "CLICKHOUSE_URL",
    async getFeatureMeta() {
      return meta;
    },
    async findFeatureMeta() {
      return meta;
    },
    async loadFeatureRows() {
      return { meta, rows };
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
  };
}

interface FakeControl {
  store: ControlStore;
  writes: BaselineSeedInput[];
}

function makeControl(options: { created?: boolean; error?: Error } = {}): FakeControl {
  const writes: BaselineSeedInput[] = [];
  const version = makePolicyVersion({
    config: defaultPolicyConfig,
    configHash: hashConfig(defaultPolicyConfig),
  });
  const record: PolicyRecord = {
    id: BASELINE_POLICY_ID,
    name: BASELINE_POLICY_NAME,
    activeVersionId: BASELINE_VERSION_ID,
    activeVersion: version,
    versions: [version],
    createdAt: new Date("2026-01-02T03:04:05.000Z"),
  };
  const store: ControlStore = {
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
      return version;
    },
    async getVersionByNumber() {
      return version;
    },
    async latestVersionNumber() {
      return 1;
    },
    async getPolicyRef() {
      return { id: record.id, activeVersionId: record.activeVersionId };
    },
    async getVersionRef() {
      return { id: version.id, policyId: version.policyId, status: version.status };
    },
    async createPolicyVersion() {
      return version;
    },
    async createActivePolicyVersion() {
      return { version, policy: record };
    },
    async activateVersion() {
      return record;
    },
    async seedBaseline(input) {
      if (options.error) throw options.error;
      writes.push(input);
      return {
        policy: record,
        created: { policy: options.created ?? true, version: options.created ?? true },
      };
    },
    async close() {},
  };
  return { store, writes };
}

describe("seedBaselinePolicy", () => {
  it("writes pol_corp_spend/pv_baseline with the default config and analytics metrics", async () => {
    const rows = [
      makeFeatureRow({ transactionId: "txn_bad" }),
      makeFeatureRow({
        transactionId: "txn_clean",
        occurredAt: new Date("2025-03-04T12:00:00.000Z"),
      }),
    ];
    const { store, writes } = makeControl();
    const summary = await seedBaselinePolicy({ control: store, analytics: makeAnalytics(rows) });

    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      policyId: BASELINE_POLICY_ID,
      name: BASELINE_POLICY_NAME,
      versionId: BASELINE_VERSION_ID,
      version: BASELINE_VERSION_NUMBER,
      versionName: BASELINE_VERSION_NAME,
      versionDescription: BASELINE_VERSION_DESCRIPTION,
      config: defaultPolicyConfig,
      configHash: hashConfig(defaultPolicyConfig),
    });
    // Both rows are matured at the label date; `txn_bad` is bad because of its
    // replica observation, `txn_clean` is assumed clean.
    expect(writes[0]?.metrics).toMatchObject({
      total: 2,
      allow: 2,
      badApprovals: 1,
      labeled: 2,
      unknown: 0,
    });

    expect(summary).toMatchObject({
      ok: true,
      policy: {
        id: BASELINE_POLICY_ID,
        name: BASELINE_POLICY_NAME,
        activeVersionId: BASELINE_VERSION_ID,
      },
      version: {
        id: BASELINE_VERSION_ID,
        version: BASELINE_VERSION_NUMBER,
        name: BASELINE_VERSION_NAME,
        description: BASELINE_VERSION_DESCRIPTION,
        status: "active",
        configHash: hashConfig(defaultPolicyConfig),
      },
      created: { policy: true, version: true },
      dataset: {
        featureVersion: "features-v1",
        rowCount: 2,
        labelAsOf: "2026-02-28T23:59:59.999Z",
        labeledRows: 2,
        unknownRows: 0,
        coverage: 1,
      },
    });
  });

  it("is idempotent: a second run verifies the baseline and writes nothing", async () => {
    const { store, writes } = makeControl({ created: false });
    const summary = await seedBaselinePolicy({ control: store, analytics: makeAnalytics() });

    expect(writes).toHaveLength(1);
    expect(summary.created).toEqual({ policy: false, version: false });
  });

  it("refuses to store metrics without analytics rows", async () => {
    const { store, writes } = makeControl();
    const analytics = makeAnalytics([]);

    await expect(seedBaselinePolicy({ control: store, analytics })).rejects.toThrow(
      "DATASET_NOT_SEEDED",
    );
    expect(writes).toHaveLength(0);
  });

  it("refuses a partially drained dataset", async () => {
    const { store, writes } = makeControl();
    const analytics: AnalyticsReader = {
      ...makeAnalytics(),
      async loadFeatureRows() {
        return {
          meta: makeFeatureMeta({ rowCount: 30_010 }),
          rows: [makeFeatureRow()],
        };
      },
    };

    await expect(seedBaselinePolicy({ control: store, analytics })).rejects.toThrow(
      "DATASET_INCOMPLETE",
    );
    expect(writes).toHaveLength(0);
  });

  it("propagates a conflicting baseline instead of replacing it", async () => {
    const { store } = makeControl({ error: new Error("BASELINE_CONFIG_MISMATCH") });

    await expect(seedBaselinePolicy({ control: store, analytics: makeAnalytics() })).rejects.toThrow(
      "BASELINE_CONFIG_MISMATCH",
    );
  });
});
