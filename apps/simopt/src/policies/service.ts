/**
 * Policy use cases: list, read, save a draft, activate, compare.
 *
 * The logic is a direct port of the pre-split `apps/web/src/lib/policies.ts`; only
 * the data access moved (control store for policies, analytics store for the
 * metrics computed when a version is saved). The behavior the contract depends on
 * is unchanged:
 *
 * - versions are immutable: saving validates the fixed configuration, computes
 *   the full-dataset metrics, and inserts one new draft with the next version
 *   number, the config hash, and a note (`"Draft version"` by default);
 * - the lifecycle decision is the pure `decideActivation` helper: unknown policy
 *   or version → 404, a version of another policy or a non-draft → 400, the
 *   already-active version → 200 with no write;
 * - activation archives the current active, activates the draft, and moves the
 *   policy pointer in one control-store transaction;
 * - compare returns the two versions and the structural `diffPolicy` output.
 *
 * Errors are the pre-split sentinel messages (`POLICY_NOT_FOUND`, …), which the
 * routes map to status codes and the stable envelope.
 */

import { randomUUID } from "node:crypto";
import { evaluatePolicy, type PolicyContext } from "@spendlab/domain/evaluator";
import { computeMetrics } from "@spendlab/domain/metrics";
import { hashConfig } from "@spendlab/domain/hash";
import { decideActivation } from "@spendlab/domain/policy-lifecycle";
import { parsePolicyConfig, type PolicyConfig } from "@spendlab/domain/policy";
import { loadLabeledRows } from "../sim/labels.js";
import type { AnalyticsReader } from "../sim/types.js";
import { toScoredRow } from "../sim/view.js";
import type { ControlStore } from "./store.js";
import type {
  ActivePolicySummary,
  PolicyRecord,
  PolicyVersionRecord,
  PolicyVersionRow,
} from "./types.js";

/** The policy surface the routes and the seed depend on. */
export interface PolicyService {
  /** False when `CONTROL_DATABASE_URL` is unset. */
  readonly configured: boolean;
  /** False when `CLICKHOUSE_URL` is unset (version metrics need the analytics rows). */
  readonly analyticsConfigured: boolean;
  list(): Promise<PolicyRecord[]>;
  get(id: string): Promise<PolicyRecord | null>;
  /** One version in the shape simulation and evaluation read. */
  getVersion(id: string): Promise<PolicyVersionRow | null>;
  /** The data summary's active-policy block; `null` with no policy. */
  activeSummary(): Promise<ActivePolicySummary | null>;
  createVersion(params: {
    policyId: string;
    config: PolicyConfig;
    note?: string;
  }): Promise<PolicyVersionRecord>;
  activate(policyId: string, versionId: string): Promise<PolicyRecord>;
  compare(
    policyId: string,
    fromVersion: number,
    toVersion: number,
  ): Promise<{ from: PolicyVersionRecord; to: PolicyVersionRecord }>;
}

export interface PolicyServiceDeps {
  control: ControlStore;
  analytics: AnalyticsReader;
  /** Test seam: the version id generator; defaults to `pv_${randomUUID()}`. */
  newVersionId?: () => string;
}

/** Create the policy use cases around the two injected stores. */
export function createPolicyService(deps: PolicyServiceDeps): PolicyService {
  const { control, analytics } = deps;
  const newVersionId = deps.newVersionId ?? (() => `pv_${randomUUID()}`);

  async function activeSummary(): Promise<ActivePolicySummary | null> {
    const policy = await control.getActivePolicy();
    if (policy === null) {
      return null;
    }
    return {
      id: policy.id,
      name: policy.name,
      activeVersion: policy.activeVersion
        ? {
            id: policy.activeVersion.id,
            version: policy.activeVersion.version,
            status: policy.activeVersion.status,
            metrics: policy.activeVersion.metrics,
            configHash: policy.activeVersion.configHash,
          }
        : null,
    };
  }

  return {
    configured: control.configured,
    analyticsConfigured: analytics.configured,

    list: () => control.listPolicies(),

    get: (id) => control.getPolicy(id),

    async getVersion(id: string): Promise<PolicyVersionRow | null> {
      const version = await control.getVersion(id);
      if (version === null) {
        return null;
      }
      return {
        id: version.id,
        version: version.version,
        status: version.status,
        config: version.config,
      };
    },

    activeSummary,

    async createVersion(params): Promise<PolicyVersionRecord> {
      const policy = await control.getPolicyRef(params.policyId);
      if (policy === null) {
        throw new Error("POLICY_NOT_FOUND");
      }

      // Same validation the pre-split service applied after the route's
      // `safePolicyConfig` gate: the stored configuration is always canonical.
      const config = parsePolicyConfig(params.config);
      const latest = await control.latestVersionNumber(params.policyId);
      const nextVersion = latest + 1;

      const { rows, labels } = await loadLabeledRows(analytics);
      const metrics = computeMetrics(
        rows.map((row) => ({
          row: toScoredRow(row, labels.get(row.transactionId)),
          decision: evaluatePolicy(row as unknown as PolicyContext, config),
        })),
      );

      return control.createPolicyVersion({
        id: newVersionId(),
        policyId: params.policyId,
        version: nextVersion,
        config,
        configHash: hashConfig(config),
        status: "draft",
        metrics,
        note: params.note ?? "Draft version",
      });
    },

    async activate(policyId: string, versionId: string): Promise<PolicyRecord> {
      const [policy, version] = await Promise.all([
        control.getPolicyRef(policyId),
        control.getVersionRef(versionId),
      ]);

      if (policy === null) {
        throw new Error("POLICY_NOT_FOUND");
      }

      const decision = decideActivation({
        version,
        policyId,
        activeVersionId: policy.activeVersionId,
      });

      if (decision.kind === "not_found") throw new Error("POLICY_VERSION_NOT_FOUND");
      if (decision.kind === "wrong_policy") throw new Error("VERSION_NOT_IN_POLICY");
      if (decision.kind === "not_draft") throw new Error("VERSION_NOT_ACTIVATABLE");

      if (decision.kind === "already_active") {
        const current = await control.getPolicy(policyId);
        if (current === null) throw new Error("POLICY_NOT_FOUND");
        return current;
      }

      return control.activateVersion(policyId, versionId);
    },

    async compare(policyId, fromVersion, toVersion) {
      const [from, to] = await Promise.all([
        control.getVersionByNumber(policyId, fromVersion),
        control.getVersionByNumber(policyId, toVersion),
      ]);
      if (from === null || to === null) throw new Error("POLICY_VERSION_NOT_FOUND");
      return { from, to };
    },
  };
}
