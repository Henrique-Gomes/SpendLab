/**
 * Control-store create-and-activate contract (`save-and-activate-version`).
 *
 * The service test pins the validation and metrics; this suite pins the write the
 * route depends on: one `$transaction` that archives the current active, inserts
 * the new version already `active`, and moves `Policy.activeVersionId` — and
 * nothing else. The Prisma client is a scripted in-memory fake injected through
 * the store's `connect` seam, so the statement order, the one-active invariant,
 * and the rollback-on-failure policy are asserted without a database.
 *
 * The fake `$transaction` snapshots the rows and restores them when the callback
 * throws, which is the guarantee Postgres gives the real store. A store that wrote
 * outside the transaction (or swallowed the failure) fails these cases.
 */

import { describe, expect, it } from "vitest";
import { defaultPolicyConfig } from "@spendlab/domain/policy";
import { hashConfig } from "@spendlab/domain/hash";
import type { PrismaClient } from "#prisma/control";
import { createPrismaControlStore } from "./store.js";
import type { PolicyRecord, PolicyVersionRecord } from "./types.js";

interface FakePolicy {
  id: string;
  name: string;
  activeVersionId: string | null;
  createdAt: Date;
}

type FakeVersion = PolicyVersionRecord;

interface FakeState {
  policies: FakePolicy[];
  versions: FakeVersion[];
}

type FailingStatement =
  | "policyVersion.updateMany"
  | "policyVersion.create"
  | "policy.update"
  | null;

const BASELINE: FakeVersion = {
  id: "pv_baseline",
  policyId: "pol_corp_spend",
  version: 1,
  name: "Baseline",
  description: "Baseline policy for corporate spend.",
  config: defaultPolicyConfig,
  configHash: hashConfig(defaultPolicyConfig),
  status: "active",
  metrics: { reviewRate: 0.579 },
  createdAt: new Date("2026-01-02T03:04:05.000Z"),
};

function initialState(): FakeState {
  return {
    policies: [
      {
        id: "pol_corp_spend",
        name: "Corporate spend policy",
        activeVersionId: BASELINE.id,
        createdAt: new Date("2026-01-02T03:04:05.000Z"),
      },
    ],
    versions: [structuredClone(BASELINE)],
  };
}

/** An in-memory Prisma subset with one transaction and a rollback. */
function makeFakePrisma(initial: FakeState = initialState(), failOn: FailingStatement = null) {
  const state = structuredClone(initial);
  const calls: string[] = [];

  function withRelations(policy: FakePolicy): PolicyRecord {
    const versions = state.versions
      .filter((version) => version.policyId === policy.id)
      .sort((left, right) => right.version - left.version);
    return {
      ...policy,
      activeVersion:
        state.versions.find((version) => version.id === policy.activeVersionId) ?? null,
      versions,
    };
  }

  const client = {
    policy: {
      async update({ where, data }: { where: { id: string }; data: { activeVersionId?: string } }) {
        calls.push("policy.update");
        if (failOn === "policy.update") throw new Error("pointer update failed");
        const policy = state.policies.find((candidate) => candidate.id === where.id);
        if (policy === undefined) throw new Error(`policy ${where.id} not found`);
        policy.activeVersionId = data.activeVersionId ?? null;
        return withRelations(policy);
      },
    },
    policyVersion: {
      async updateMany({
        where,
        data,
      }: {
        where: { policyId: string; status: string };
        data: { status: string };
      }) {
        calls.push("policyVersion.updateMany");
        if (failOn === "policyVersion.updateMany") throw new Error("archive failed");
        let count = 0;
        for (const version of state.versions) {
          if (version.policyId === where.policyId && version.status === where.status) {
            version.status = data.status;
            count += 1;
          }
        }
        return { count };
      },
      async create({ data }: { data: Omit<FakeVersion, "createdAt"> }) {
        calls.push("policyVersion.create");
        if (failOn === "policyVersion.create") throw new Error("insert failed");
        if (state.versions.some((version) => version.id === data.id)) {
          throw new Error(`unique constraint: ${data.id}`);
        }
        const created: FakeVersion = { ...data, createdAt: new Date("2026-01-03T00:00:00.000Z") };
        state.versions.push(created);
        return created;
      },
    },
    async $transaction<T>(callback: (transaction: unknown) => Promise<T>): Promise<T> {
      calls.push("$transaction:begin");
      const snapshot = structuredClone(state);
      try {
        const result = await callback(client);
        calls.push("$transaction:commit");
        return result;
      } catch (error) {
        state.policies = snapshot.policies;
        state.versions = snapshot.versions;
        calls.push("$transaction:rollback");
        throw error;
      }
    },
    async $disconnect(): Promise<void> {},
  };

  return { client, state, calls };
}

function makeStore(fake: ReturnType<typeof makeFakePrisma>) {
  return createPrismaControlStore({
    controlDatabaseUrl: "postgresql://test/control",
    connect: async () => fake.client as unknown as PrismaClient,
  });
}

function statuses(fake: ReturnType<typeof makeFakePrisma>): [string, string][] {
  return fake.state.versions.map((version) => [version.id, version.status]);
}

describe("createActivePolicyVersion", () => {
  it("archives the previous active, inserts the new active, and moves the pointer in one transaction", async () => {
    const fake = makeFakePrisma();
    const store = makeStore(fake);

    const created = await store.createActivePolicyVersion({
      id: "pv_live",
      policyId: "pol_corp_spend",
      version: 2,
      name: "Live cap",
      description: "Applied to the live policy.",
      config: defaultPolicyConfig,
      configHash: hashConfig(defaultPolicyConfig),
      metrics: { reviewRate: 0.4 },
    });

    expect(created.version).toMatchObject({
      id: "pv_live",
      policyId: "pol_corp_spend",
      version: 2,
      status: "active",
      name: "Live cap",
      description: "Applied to the live policy.",
    });
    expect(created.policy.activeVersionId).toBe("pv_live");
    expect(created.policy.activeVersion?.id).toBe("pv_live");

    // Exactly one active version, and it is the one just created.
    expect(statuses(fake)).toEqual([
      ["pv_baseline", "archived"],
      ["pv_live", "active"],
    ]);
    expect(fake.state.policies[0]?.activeVersionId).toBe("pv_live");

    // One transaction, and the three writes happen in it, in lifecycle order.
    expect(fake.calls).toEqual([
      "$transaction:begin",
      "policyVersion.updateMany",
      "policyVersion.create",
      "policy.update",
      "$transaction:commit",
    ]);
  });

  it("leaves every version and the pointer untouched when the insert fails", async () => {
    const fake = makeFakePrisma(initialState(), "policyVersion.create");
    const store = makeStore(fake);

    await expect(
      store.createActivePolicyVersion({
        id: "pv_live",
        policyId: "pol_corp_spend",
        version: 2,
        name: "Live cap",
        description: null,
        config: defaultPolicyConfig,
        configHash: hashConfig(defaultPolicyConfig),
        metrics: {},
      }),
    ).rejects.toThrow("insert failed");

    // The archival and the insert both rolled back: no new version, no status
    // change, no pointer move.
    expect(statuses(fake)).toEqual([["pv_baseline", "active"]]);
    expect(fake.state.policies[0]?.activeVersionId).toBe("pv_baseline");
    expect(fake.calls).toContain("$transaction:rollback");
  });

  it("leaves every version and the pointer untouched when the pointer update fails", async () => {
    const fake = makeFakePrisma(initialState(), "policy.update");
    const store = makeStore(fake);

    await expect(
      store.createActivePolicyVersion({
        id: "pv_live",
        policyId: "pol_corp_spend",
        version: 2,
        name: "Live cap",
        description: null,
        config: defaultPolicyConfig,
        configHash: hashConfig(defaultPolicyConfig),
        metrics: {},
      }),
    ).rejects.toThrow("pointer update failed");

    expect(statuses(fake)).toEqual([["pv_baseline", "active"]]);
    expect(fake.state.policies[0]?.activeVersionId).toBe("pv_baseline");
  });

  it("never modifies an existing version's data: only its status moves", async () => {
    const fake = makeFakePrisma();
    const store = makeStore(fake);

    await store.createActivePolicyVersion({
      id: "pv_live",
      policyId: "pol_corp_spend",
      version: 2,
      name: "Live cap",
      description: null,
      config: defaultPolicyConfig,
      configHash: hashConfig(defaultPolicyConfig),
      metrics: {},
    });

    const baseline = fake.state.versions.find((version) => version.id === "pv_baseline");
    expect(baseline).toMatchObject({
      name: BASELINE.name,
      description: BASELINE.description,
      config: BASELINE.config,
      configHash: BASELINE.configHash,
      metrics: BASELINE.metrics,
      createdAt: BASELINE.createdAt,
      status: "archived",
    });
    // The policy's stable name is never written by a version create.
    expect(fake.state.policies[0]?.name).toBe("Corporate spend policy");
  });

  it("does not run a transaction for the draft path", async () => {
    const fake = makeFakePrisma();
    const store = makeStore(fake);

    const draft = await store.createPolicyVersion({
      id: "pv_draft",
      policyId: "pol_corp_spend",
      version: 2,
      name: "Draft",
      description: null,
      config: defaultPolicyConfig,
      configHash: hashConfig(defaultPolicyConfig),
      status: "draft",
      metrics: {},
    });

    expect(draft.status).toBe("draft");
    expect(fake.calls).toEqual(["policyVersion.create"]);
    expect(statuses(fake)).toEqual([
      ["pv_baseline", "active"],
      ["pv_draft", "draft"],
    ]);
    expect(fake.state.policies[0]?.activeVersionId).toBe("pv_baseline");
  });
});
