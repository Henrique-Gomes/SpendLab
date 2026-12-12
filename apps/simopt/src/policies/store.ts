/**
 * `db-control` store: policy and policy-version CRUD.
 *
 * This is the pre-split `apps/web/src/lib/policies.ts` Prisma access moved behind
 * an injected store, with the same queries and the same shape:
 *
 * - `listPolicies` / `getPolicy` include the active version and the full version
 *   history ordered newest first (`version: "desc"`), and list by `createdAt`
 *   ascending — the pre-split dashboard's "first policy" semantics;
 * - `createPolicyVersion` inserts one immutable draft with its version name and
 *   description; the stable policy name is never written by a version create;
 * - `createActivePolicyVersion` is the Save and Activate write: archive the
 *   current active, insert the new version already `active`, and move the policy
 *   pointer **in one transaction** (`save-and-activate-version`). There is no
 *   intermediate draft: a failure rolls all three writes back and leaves the
 *   previous active and the pointer untouched;
 * - `activateVersion` archives the current active, flips the requested version to
 *   active, and moves the policy pointer **in one transaction**, so the two
 *   sources of truth cannot disagree. Version metadata and the stable policy name
 *   are untouched by an activation;
 * - `seedBaseline` is the deterministic baseline writer used by
 *   `npm run db:seed:simopt` (see `src/seed/control-policy.ts`): it creates the
 *   baseline policy, version, and pointer once, verifies an existing baseline's
 *   configuration/hash, and repairs only the documented seed-owned metadata (the
 *   stable policy name and the baseline version name/description) so a migrated
 *   control store converges on the seeded baseline.
 *
 * The client is generated into the gitignored `apps/simopt/generated/control` and
 * imported lazily through `#prisma/control`, so the service boots, health
 * answers, and unit tests run without `npm run db:generate`.
 *
 * Nothing here touches `db-analytics`: the service composes the two stores, so
 * the policy store stays a pure control-plane component.
 */

import type { Prisma, PrismaClient } from "#prisma/control";
import type {
  PolicyRecord,
  PolicyRef,
  PolicyVersionRecord,
  PolicyVersionRef,
} from "./types.js";

/** The active version plus the history, ordered newest first. */
const POLICY_INCLUDE = {
  activeVersion: true,
  versions: { orderBy: { version: "desc" as const } },
};

/** A version insert: everything is written once, at creation. */
export interface NewPolicyVersion {
  id: string;
  policyId: string;
  version: number;
  /** Version label (1–80 characters); metadata, not configuration. */
  name: string;
  /** Optional version description (at most 500 characters). */
  description: string | null;
  config: unknown;
  configHash: string;
  status: string;
  metrics: unknown;
}

/**
 * The insert for a version that becomes active immediately (`save-and-activate`).
 *
 * There is no `status` field: the create-and-activate transaction writes
 * `active` itself, so no caller can create an "active insert" that is not the
 * active version, and the draft path (`createPolicyVersion`) keeps its status
 * parameter.
 */
export type NewActivePolicyVersion = Omit<NewPolicyVersion, "status">;

/** What the create-and-activate transaction wrote: the new active version and the policy. */
export interface CreatedActivePolicyVersion {
  version: PolicyVersionRecord;
  policy: PolicyRecord;
}

/** The deterministic baseline the seed writes once. */
export interface BaselineSeedInput {
  policyId: string;
  /** Stable policy name (policy identity, not version metadata). */
  name: string;
  versionId: string;
  version: number;
  /** Baseline version label. */
  versionName: string;
  /** Baseline version description. */
  versionDescription: string | null;
  config: unknown;
  configHash: string;
  metrics: unknown;
}

/** What the baseline seed created, as opposed to verified. */
export interface BaselineSeedResult {
  policy: PolicyRecord;
  created: { policy: boolean; version: boolean };
}

/** The control-plane seam the policy service, the routes, and the seed use. */
export interface ControlStore {
  /** False when `CONTROL_DATABASE_URL` is unset; routes answer 503. */
  readonly configured: boolean;
  listPolicies(): Promise<PolicyRecord[]>;
  getPolicy(id: string): Promise<PolicyRecord | null>;
  /** The first policy by `createdAt`, with its active version (data summary). */
  getActivePolicy(): Promise<PolicyRecord | null>;
  getVersion(id: string): Promise<PolicyVersionRecord | null>;
  getVersionByNumber(policyId: string, version: number): Promise<PolicyVersionRecord | null>;
  /** Highest version number for a policy; `0` when it has none. */
  latestVersionNumber(policyId: string): Promise<number>;
  getPolicyRef(id: string): Promise<PolicyRef | null>;
  getVersionRef(id: string): Promise<PolicyVersionRef | null>;
  createPolicyVersion(input: NewPolicyVersion): Promise<PolicyVersionRecord>;
  /**
   * Create one version already `active`, archive the current active, and move the
   * policy pointer in one transaction. Nothing is written when it fails.
   */
  createActivePolicyVersion(input: NewActivePolicyVersion): Promise<CreatedActivePolicyVersion>;
  /** Archive the active version, activate `versionId`, move the pointer. */
  activateVersion(policyId: string, versionId: string): Promise<PolicyRecord>;
  /** Create the baseline once; verify and leave an existing one untouched. */
  seedBaseline(input: BaselineSeedInput): Promise<BaselineSeedResult>;
  close(): Promise<void>;
}

/** Minimal logger seam; `app.log` satisfies it. */
export interface ControlStoreLogger {
  error(context: Record<string, unknown>, message: string): void;
}

export interface PrismaControlStoreOptions {
  /** `CONTROL_DATABASE_URL`; `undefined` keeps the store unconfigured. */
  controlDatabaseUrl: string | undefined;
  logger?: ControlStoreLogger;
  /**
   * Test seam: resolve the Prisma client. Defaults to the generated
   * `#prisma/control` client over `controlDatabaseUrl`; the store contract test
   * supplies a scripted client so the transaction statements and the rollback
   * policy are asserted without a database.
   */
  connect?: () => Promise<PrismaClient>;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Create the Prisma-backed control store.
 *
 * The client is created on first use, so a service with a missing or unreachable
 * control store still boots; health reports the store down and API routes answer
 * `503 STORE_UNAVAILABLE`.
 */
export function createPrismaControlStore(options: PrismaControlStoreOptions): ControlStore {
  const { controlDatabaseUrl, logger, connect } = options;

  let client: PrismaClient | undefined;
  let loading: Promise<PrismaClient> | undefined;

  async function load(): Promise<PrismaClient> {
    if (client !== undefined) {
      return client;
    }
    if (connect === undefined) {
      if (controlDatabaseUrl === undefined || controlDatabaseUrl.length === 0) {
        throw new Error("CONTROL_DATABASE_URL is not set");
      }
    }
    if (loading === undefined) {
      loading = (async () => {
        if (connect !== undefined) {
          return connect();
        }
        const { PrismaClient: ControlClient } = await import("#prisma/control");
        return new ControlClient({ datasourceUrl: controlDatabaseUrl });
      })();
      // Do not cache a failed load: the next request retries the import instead
      // of failing forever with a stale rejection.
      loading.catch(() => {
        loading = undefined;
      });
    }
    client = await loading;
    return client;
  }

  function asPolicy(policy: unknown): PolicyRecord {
    return policy as PolicyRecord;
  }

  function asVersion(version: unknown): PolicyVersionRecord {
    return version as PolicyVersionRecord;
  }

  return {
    configured: controlDatabaseUrl !== undefined && controlDatabaseUrl.length > 0,

    async listPolicies(): Promise<PolicyRecord[]> {
      const prisma = await load();
      const policies = await prisma.policy.findMany({
        include: POLICY_INCLUDE,
        orderBy: { createdAt: "asc" },
      });
      return policies.map(asPolicy);
    },

    async getPolicy(id: string): Promise<PolicyRecord | null> {
      const prisma = await load();
      const policy = await prisma.policy.findUnique({ where: { id }, include: POLICY_INCLUDE });
      return policy === null ? null : asPolicy(policy);
    },

    async getActivePolicy(): Promise<PolicyRecord | null> {
      const prisma = await load();
      const policy = await prisma.policy.findFirst({
        include: POLICY_INCLUDE,
        orderBy: { createdAt: "asc" },
      });
      return policy === null ? null : asPolicy(policy);
    },

    async getVersion(id: string): Promise<PolicyVersionRecord | null> {
      const prisma = await load();
      const version = await prisma.policyVersion.findUnique({ where: { id } });
      return version === null ? null : asVersion(version);
    },

    async getVersionByNumber(
      policyId: string,
      version: number,
    ): Promise<PolicyVersionRecord | null> {
      const prisma = await load();
      const found = await prisma.policyVersion.findUnique({
        where: { policyId_version: { policyId, version } },
      });
      return found === null ? null : asVersion(found);
    },

    async latestVersionNumber(policyId: string): Promise<number> {
      const prisma = await load();
      const latest = await prisma.policyVersion.aggregate({
        where: { policyId },
        _max: { version: true },
      });
      return latest._max.version ?? 0;
    },

    async getPolicyRef(id: string): Promise<PolicyRef | null> {
      const prisma = await load();
      return prisma.policy.findUnique({
        where: { id },
        select: { id: true, activeVersionId: true },
      });
    },

    async getVersionRef(id: string): Promise<PolicyVersionRef | null> {
      const prisma = await load();
      return prisma.policyVersion.findUnique({
        where: { id },
        select: { id: true, policyId: true, status: true },
      });
    },

    async createPolicyVersion(input: NewPolicyVersion): Promise<PolicyVersionRecord> {
      const prisma = await load();
      const version = await prisma.policyVersion.create({
        data: {
          id: input.id,
          policyId: input.policyId,
          version: input.version,
          name: input.name,
          description: input.description,
          config: input.config as Prisma.InputJsonValue,
          configHash: input.configHash,
          status: input.status,
          metrics: input.metrics as Prisma.InputJsonValue,
        },
      });
      return asVersion(version);
    },

    /**
     * Save and Activate (`save-and-activate-version`): one control transaction.
     *
     * The order is the one the lifecycle needs: archive whatever is active, insert
     * the new version already `active`, then point the policy at it. There is no
     * intermediate draft and no second write; if any statement fails, Postgres
     * rolls the transaction back, so the previous active version and the pointer
     * are exactly as they were.
     *
     * The insert writes `status: "active"` itself — `NewActivePolicyVersion` has no
     * status field — so the only way this method can leave the policy is with one
     * active version, the one it just created.
     */
    async createActivePolicyVersion(
      input: NewActivePolicyVersion,
    ): Promise<CreatedActivePolicyVersion> {
      const prisma = await load();
      const created = await prisma.$transaction(async (transaction) => {
        await transaction.policyVersion.updateMany({
          where: { policyId: input.policyId, status: "active" },
          data: { status: "archived" },
        });
        const version = await transaction.policyVersion.create({
          data: {
            id: input.id,
            policyId: input.policyId,
            version: input.version,
            name: input.name,
            description: input.description,
            config: input.config as Prisma.InputJsonValue,
            configHash: input.configHash,
            status: "active",
            metrics: input.metrics as Prisma.InputJsonValue,
          },
        });
        const policy = await transaction.policy.update({
          where: { id: input.policyId },
          data: { activeVersionId: input.id },
          include: POLICY_INCLUDE,
        });
        return { version, policy };
      });
      return { version: asVersion(created.version), policy: asPolicy(created.policy) };
    },

    async activateVersion(policyId: string, versionId: string): Promise<PolicyRecord> {
      const prisma = await load();
      const policy = await prisma.$transaction(async (transaction) => {
        await transaction.policyVersion.updateMany({
          where: { policyId, status: "active" },
          data: { status: "archived" },
        });
        await transaction.policyVersion.update({
          where: { id: versionId },
          data: { status: "active" },
        });
        return transaction.policy.update({
          where: { id: policyId },
          data: { activeVersionId: versionId },
          include: POLICY_INCLUDE,
        });
      });
      return asPolicy(policy);
    },

    async seedBaseline(input: BaselineSeedInput): Promise<BaselineSeedResult> {
      const prisma = await load();

      return prisma.$transaction(async (transaction) => {
        let policy = await transaction.policy.findUnique({
          where: { id: input.policyId },
          include: POLICY_INCLUDE,
        });
        const byId = await transaction.policyVersion.findUnique({
          where: { id: input.versionId },
        });

        if (byId !== null) {
          if (byId.policyId !== input.policyId || byId.version !== input.version) {
            throw new Error(
              `BASELINE_VERSION_CONFLICT: ${byId.id} is version ${byId.version} of ${byId.policyId}`,
            );
          }
          if (byId.configHash !== input.configHash) {
            throw new Error(
              `BASELINE_CONFIG_MISMATCH: ${byId.id} has config hash ${byId.configHash}, expected ${input.configHash}`,
            );
          }
          if (policy === null) {
            throw new Error(`BASELINE_POLICY_MISSING: ${input.policyId} has a baseline version but no policy`);
          }
          // The seeded baseline is seed-owned: repair its documented metadata
          // (stable policy name and baseline version name/description) so a control
          // store migrated from the old note/description columns converges on the
          // seeded labels. Configuration, hash, metrics, createdAt, status, and an
          // existing activation pointer/history are never rewritten.
          if (byId.name !== input.versionName || byId.description !== input.versionDescription) {
            await transaction.policyVersion.update({
              where: { id: input.versionId },
              data: {
                name: input.versionName,
                description: input.versionDescription,
              },
            });
          }
          if (policy.activeVersionId === null && byId.status === "active") {
            policy = await transaction.policy.update({
              where: { id: input.policyId },
              data: { activeVersionId: input.versionId },
              include: POLICY_INCLUDE,
            });
          }
          if (policy.name !== input.name) {
            policy = await transaction.policy.update({
              where: { id: input.policyId },
              data: { name: input.name },
              include: POLICY_INCLUDE,
            });
          }
          // The version update above may have changed a row the included policy
          // snapshot still holds; read the verified baseline back before reporting.
          const verified = await transaction.policy.findUnique({
            where: { id: input.policyId },
            include: POLICY_INCLUDE,
          });
          if (verified === null) {
            throw new Error(`BASELINE_POLICY_MISSING: ${input.policyId} disappeared during the seed`);
          }
          return {
            policy: asPolicy(verified),
            created: { policy: false, version: false },
          };
        }

        const byNumber = await transaction.policyVersion.findUnique({
          where: {
            policyId_version: { policyId: input.policyId, version: input.version },
          },
        });
        if (byNumber !== null) {
          throw new Error(
            `BASELINE_VERSION_CONFLICT: ${byNumber.id} already holds version ${byNumber.version} of ${input.policyId}`,
          );
        }

        let createdPolicy = false;
        if (policy === null) {
          policy = await transaction.policy.create({
            data: {
              id: input.policyId,
              name: input.name,
            },
            include: POLICY_INCLUDE,
          });
          createdPolicy = true;
        } else {
          // Deterministic identity: a re-run of the seed restores the documented
          // stable policy name instead of drifting with a manual edit. Descriptions
          // live on versions and are never written here.
          policy = await transaction.policy.update({
            where: { id: input.policyId },
            data: { name: input.name },
            include: POLICY_INCLUDE,
          });
        }

        // At most one active version, even if the store already held another one.
        await transaction.policyVersion.updateMany({
          where: { policyId: input.policyId, status: "active" },
          data: { status: "archived" },
        });
        await transaction.policyVersion.create({
          data: {
            id: input.versionId,
            policyId: input.policyId,
            version: input.version,
            name: input.versionName,
            description: input.versionDescription,
            config: input.config as Prisma.InputJsonValue,
            configHash: input.configHash,
            status: "active",
            metrics: input.metrics as Prisma.InputJsonValue,
          },
        });
        const seeded = await transaction.policy.update({
          where: { id: input.policyId },
          data: { activeVersionId: input.versionId },
          include: POLICY_INCLUDE,
        });

        return { policy: asPolicy(seeded), created: { policy: createdPolicy, version: true } };
      });
    },

    async close(): Promise<void> {
      const active = client;
      client = undefined;
      loading = undefined;
      if (active === undefined) {
        return;
      }
      await active.$disconnect().catch((error: unknown) => {
        logger?.error({ err: describeError(error) }, "control client could not be disconnected");
      });
    },
  };
}
