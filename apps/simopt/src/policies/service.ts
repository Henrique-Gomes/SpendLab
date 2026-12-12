/**
 * Policy use cases: list, read, save a draft, save and activate, activate, compare.
 *
 * The logic is a direct port of the pre-split `apps/web/src/lib/policies.ts`; only
 * the data access moved (control store for policies, analytics store for the
 * metrics computed when a version is saved) and version metadata was added by
 * `version-policy-metadata`. The behavior the contract depends on is:
 *
 * - versions are immutable: saving validates the fixed configuration and the
 *   version metadata (name 1–80 trimmed characters, description at most 500),
 *   computes the full-dataset metrics, and inserts one new version with the next
 *   version number, the config hash, and the submitted version name/description;
 * - Save and Activate (`save-and-activate-version`) is the same validated,
 *   measured payload handed to a different control transaction: one version is
 *   created already active, the previous active is archived, and the policy
 *   pointer moves — all in one transaction, with no intermediate draft. A failure
 *   creates no version and changes no pointer;
 * - configuration and version metadata are separate: the config hash covers the
 *   configuration only, and the stable policy name is never written by a version
 *   create;
 * - the lifecycle decision is the pure `decideActivation` helper: unknown policy
 *   or version → 404, a version of another policy or a non-draft → 400, the
 *   already-active version → 200 with no write;
 * - activation archives the current active, activates the draft, and moves the
 *   policy pointer in one control-store transaction; it never changes a version's
 *   name, description, config, hash, or metrics, and never changes the policy name;
 * - compare returns the two versions and the structural `diffPolicy` output;
 * - the policy-level rename path (`PATCH /api/policies/:id`) is gone: the stable
 *   policy name is set at policy creation/seed, and an operator names a version in
 *   the fixed-form editor instead.
 *
 * Errors are the pre-split sentinel messages (`POLICY_NOT_FOUND`, …), which the
 * routes map to status codes and the stable envelope. Rejected version metadata is
 * `INVALID_VERSION_NAME` / `INVALID_VERSION_DESCRIPTION`, mapped to the 400
 * `INVALID_PAYLOAD` validation answer.
 */

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { evaluatePolicy, type PolicyContext } from "@spendlab/domain/evaluator";
import { computeMetrics } from "@spendlab/domain/metrics";
import { hashConfig } from "@spendlab/domain/hash";
import { decideActivation } from "@spendlab/domain/policy-lifecycle";
import { parsePolicyConfig, type PolicyConfig } from "@spendlab/domain/policy";
import { loadLabeledRows } from "../sim/labels.js";
import type { AnalyticsReader } from "../sim/types.js";
import { toScoredRow } from "../sim/view.js";
import type { ControlStore, CreatedActivePolicyVersion } from "./store.js";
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
    /** Version label, 1–80 characters after trimming. Required. */
    name: string;
    /** Optional version description, at most 500 characters after trimming. */
    description?: string | null;
  }): Promise<PolicyVersionRecord>;
  /**
   * Save and Activate: create one new version already `active`, archive the
   * current active, and move the pointer in one control transaction. There is no
   * intermediate draft, and a failure creates nothing (`save-and-activate-version`).
   */
  createActiveVersion(params: {
    policyId: string;
    config: PolicyConfig;
    /** Version label, 1–80 characters after trimming. Required. */
    name: string;
    /** Optional version description, at most 500 characters after trimming. */
    description?: string | null;
  }): Promise<CreatedActivePolicyVersion>;
  activate(policyId: string, versionId: string): Promise<PolicyRecord>;
  compare(
    policyId: string,
    fromVersion: number,
    toVersion: number,
  ): Promise<{ from: PolicyVersionRecord; to: PolicyVersionRecord }>;
}

/** Longest accepted version name, in characters after trimming. */
export const VERSION_NAME_MAX_LENGTH = 80;

/** Longest accepted version description, in characters after trimming. */
export const VERSION_DESCRIPTION_MAX_LENGTH = 500;

/** Sentinel message for a rejected version name; the route maps it to 400. */
export const INVALID_VERSION_NAME = "INVALID_VERSION_NAME";

/** Sentinel message for a rejected version description; the route maps it to 400. */
export const INVALID_VERSION_DESCRIPTION = "INVALID_VERSION_DESCRIPTION";

/**
 * The version-name contract: 1–80 characters after trimming.
 *
 * This is the same rule the old policy-level name used. The route validates the
 * create-version body with this schema and the service re-applies it through
 * `normalizeVersionName`, so the HTTP layer and the use case cannot drift; the web
 * editor mirrors the same 1–80 rule.
 */
export const versionNameSchema = z
  .string()
  .transform((value) => value.trim())
  .refine((value) => value.length >= 1 && value.length <= VERSION_NAME_MAX_LENGTH, {
    message: `Version name must be 1–${VERSION_NAME_MAX_LENGTH} characters after trimming`,
  });

/**
 * The version-description contract: optional, at most 500 characters after
 * trimming. An empty or whitespace-only description is stored as `null`.
 */
export const versionDescriptionSchema = z
  .string()
  .transform((value) => value.trim())
  .refine((value) => value.length <= VERSION_DESCRIPTION_MAX_LENGTH, {
    message: `Version description must be at most ${VERSION_DESCRIPTION_MAX_LENGTH} characters after trimming`,
  })
  .transform((value) => (value.length === 0 ? null : value));

/** Trim and validate a version name, returning the value to store. */
export function normalizeVersionName(name: string): string {
  const parsed = versionNameSchema.safeParse(name);
  if (!parsed.success) {
    throw new Error(INVALID_VERSION_NAME);
  }
  return parsed.data;
}

/** Trim and validate an optional version description, returning `null` when empty. */
export function normalizeVersionDescription(description: string | null | undefined): string | null {
  if (description === null || description === undefined) {
    return null;
  }
  const parsed = versionDescriptionSchema.safeParse(description);
  if (!parsed.success) {
    throw new Error(INVALID_VERSION_DESCRIPTION);
  }
  return parsed.data;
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

  /** The payload the two version-create paths share, fully validated. */
  interface PreparedVersion {
    policyId: string;
    name: string;
    description: string | null;
    config: PolicyConfig;
    version: number;
    configHash: string;
    metrics: unknown;
  }

  /**
   * Validate and measure a version-create payload, without writing anything.
   *
   * Both the draft path and Save and Activate run exactly this: the same version
   * metadata rules, the same configuration schema, the same next version number,
   * and the same full-dataset metrics computed over ClickHouse before the write.
   * The only difference between the two paths is the control-store transaction
   * the prepared payload is handed to.
   */
  async function prepareVersion(params: {
    policyId: string;
    config: PolicyConfig;
    name: string;
    description?: string | null;
  }): Promise<PreparedVersion> {
    // Validate the metadata before any store or analytics read: a rejected name
    // or description creates nothing and costs no dataset scan.
    const name = normalizeVersionName(params.name);
    const description = normalizeVersionDescription(params.description);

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

    return {
      policyId: params.policyId,
      name,
      description,
      config,
      version: nextVersion,
      configHash: hashConfig(config),
      metrics,
    };
  }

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
            name: policy.activeVersion.name,
            description: policy.activeVersion.description,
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
      const prepared = await prepareVersion(params);

      // The stable policy name stays on the policy row; only the new draft's
      // version metadata is written here. The config hash excludes the metadata.
      return control.createPolicyVersion({
        id: newVersionId(),
        policyId: prepared.policyId,
        version: prepared.version,
        name: prepared.name,
        description: prepared.description,
        config: prepared.config,
        configHash: prepared.configHash,
        status: "draft",
        metrics: prepared.metrics,
      });
    },

    async createActiveVersion(params): Promise<CreatedActivePolicyVersion> {
      const prepared = await prepareVersion(params);

      // One control transaction archives the current active, inserts this version
      // already active, and points the policy at it. Metrics were computed above,
      // before the write; a failure here creates no version and moves no pointer.
      return control.createActivePolicyVersion({
        id: newVersionId(),
        policyId: prepared.policyId,
        version: prepared.version,
        name: prepared.name,
        description: prepared.description,
        config: prepared.config,
        configHash: prepared.configHash,
        metrics: prepared.metrics,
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
