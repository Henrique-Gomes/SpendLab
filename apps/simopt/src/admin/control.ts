/**
 * Control-store reset for `db-control` (task 4.6; baseline restoration in 7.1).
 *
 * Reset puts the sandbox back at the **seeded baseline**. In the control store
 * that is one policy, `pol_corp_spend`, with one version, `pv_baseline`, active,
 * exactly what `npm run db:seed:simopt` writes (`src/seed/control-policy.ts`).
 * Everything else is experiment state the sandbox created after the seed.
 *
 * A reset therefore, in one Postgres transaction:
 *
 * 1. **deletes every non-baseline version of the baseline policy** — drafts the
 *    optimizer accepted or the editor saved, and versions an activation promoted
 *    (the e2e's accepted draft is one of these). A reset after an activation must
 *    not leave the promoted draft active: `pv_baseline` is the only version the
 *    reset can recreate, so it is the only version it keeps;
 * 2. **deletes drafts of every other policy** — the old draft-only purge, kept for
 *    a control store that holds a policy this build did not seed (the API tests
 *    create their own; the product has no policy-create route). The active
 *    version of such a policy is untouched, because the reset cannot recreate it;
 * 3. **re-activates `pv_baseline`** when an activation had archived it, and
 *    **re-points `Policy.activeVersionId` at it**.
 *
 * What survives: the `Policy` row itself, the `pv_baseline` row (its stable
 * policy name, version name/description, config, hash, metrics, and `createdAt`
 * are never rewritten), and any other policy with its active version. What is
 * lost: every draft, every activation that
 * promoted a non-baseline version, and therefore the archived history those
 * activations produced — the reset reports it as deleted versions instead of
 * leaving a version history that disagrees with the active pointer.
 *
 * The step order inside the transaction matters for one reason: deleting the
 * active version fires the `Policy.activeVersionId` foreign key's `ON DELETE SET
 * NULL`, so the pointer update must run **after** the deletes, never
 * concurrently. Running the statements sequentially on one checked-out client
 * gives that order; it is also why this module does not use one data-modifying
 * CTE.
 *
 * The store is reached with `pg`, not the generated Prisma client: admin
 * maintenance must not depend on a client generated into a gitignored directory.
 */

import type { QueryResult, QueryResultRow } from "pg";
import { BASELINE_POLICY_ID, BASELINE_VERSION_ID } from "../policies/baseline.js";
import { createLazyPool, type LazyPool } from "../stores.js";

/** One connection is enough: a short transaction of four statements. */
const RESET_POOL_SIZE = 1;

/** Waits for an in-flight activation/draft write to commit. */
const RESET_QUERY_TIMEOUT_MS = 30_000;

/**
 * Every version the sandbox created, in one statement: all non-baseline
 * versions of the baseline policy (whatever their status), plus drafts of any
 * other policy. `$1` is the baseline policy id, `$2` the baseline version id.
 *
 * `RETURNING "status"` is what lets the caller report drafts and versions
 * separately without a second read.
 */
export const DELETE_SANDBOX_VERSIONS_SQL = `DELETE FROM "PolicyVersion"
 WHERE ("policyId" = $1 AND "id" <> $2)
    OR ("policyId" <> $1 AND "status" = 'draft')
 RETURNING "status"`;

/** Put the seeded baseline version back to `active` if an activation archived it. */
export const RESTORE_BASELINE_VERSION_SQL = `UPDATE "PolicyVersion"
 SET "status" = 'active'
 WHERE "id" = $1 AND "status" <> 'active'`;

/** Re-point the baseline policy at its seeded version (`$1` version, `$2` policy). */
export const RESTORE_BASELINE_POINTER_SQL = `UPDATE "Policy"
 SET "activeVersionId" = $1
 WHERE "id" = $2 AND "activeVersionId" IS DISTINCT FROM $1`;

/** Read the baseline back inside the same transaction (`$1` version, `$2` policy). */
export const READ_BASELINE_STATE_SQL = `SELECT
   (SELECT "status" FROM "PolicyVersion" WHERE "id" = $1) AS "versionStatus",
   (SELECT "activeVersionId" FROM "Policy" WHERE "id" = $2) AS "activeVersionId"`;

/** What the control-store reset removed and restored. */
export interface ControlResetSummary {
  /** Draft `PolicyVersion` rows deleted, across every policy. */
  drafts: number;
  /** Versions deleted from the baseline policy: every one except `pv_baseline`. */
  versions: number;
  /**
   * True when `pv_baseline` exists, is `active`, and the baseline policy's
   * pointer names it. False only for a control store whose baseline seed never
   * ran (a reset cannot restore a policy it did not seed).
   */
  baselineRestored: boolean;
}

/** The control-store reset seam the reset service depends on. */
export interface ControlResetter {
  /** Delete the sandbox's versions and restore the seeded baseline. */
  resetControl(): Promise<ControlResetSummary>;
  close(): Promise<void>;
}

/** The subset of `pg.PoolClient` the reset uses; a test seam. */
export interface ControlResetClient {
  query<T extends QueryResultRow = QueryResultRow>(
    sql: string,
    values?: unknown[],
  ): Promise<QueryResult<T>>;
  release(): void;
}

export interface ControlResetterOptions {
  /** `CONTROL_DATABASE_URL`; `undefined` fails the reset when it runs. */
  controlDatabaseUrl: string | undefined;
  /**
   * Test seam: check out one client. Defaults to the lazy pool; the contract
   * tests supply a scripted client so the statement order and the failure policy
   * are asserted without a database.
   */
  connect?: () => Promise<ControlResetClient>;
}

/**
 * Create the control-store resetter.
 *
 * The pool is created on first use, so a service with a missing control URL
 * still boots; the reset fails when it runs and the reset route reports a 500.
 */
export function createControlResetter(options: ControlResetterOptions): ControlResetter {
  const pool: LazyPool = createLazyPool(
    "control",
    "CONTROL_DATABASE_URL",
    options.controlDatabaseUrl,
    { max: RESET_POOL_SIZE, queryTimeoutMs: RESET_QUERY_TIMEOUT_MS },
  );

  const connect: () => Promise<ControlResetClient> =
    options.connect ?? (() => pool.get().connect());

  return {
    async resetControl(): Promise<ControlResetSummary> {
      const client = await connect();
      try {
        await client.query("BEGIN");

        const deleted = await client.query<{ status: string }>(DELETE_SANDBOX_VERSIONS_SQL, [
          BASELINE_POLICY_ID,
          BASELINE_VERSION_ID,
        ]);
        const drafts = deleted.rows.filter((row) => row.status === "draft").length;
        const versions = deleted.rows.length;

        await client.query(RESTORE_BASELINE_VERSION_SQL, [BASELINE_VERSION_ID]);
        await client.query(RESTORE_BASELINE_POINTER_SQL, [BASELINE_VERSION_ID, BASELINE_POLICY_ID]);

        const state = await client.query<{
          versionStatus: string | null;
          activeVersionId: string | null;
        }>(READ_BASELINE_STATE_SQL, [BASELINE_VERSION_ID, BASELINE_POLICY_ID]);

        const baselineRestored =
          state.rows[0]?.versionStatus === "active" &&
          state.rows[0]?.activeVersionId === BASELINE_VERSION_ID;

        await client.query("COMMIT");

        return { drafts, versions, baselineRestored };
      } catch (error) {
        // A failed statement leaves the transaction open; roll it back so the
        // store is untouched, then let the reset name the step.
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },
    close: () => pool.close(),
  };
}
