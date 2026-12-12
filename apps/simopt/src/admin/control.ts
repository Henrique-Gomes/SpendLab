/**
 * Control-store draft purge for `db-control` (task 4.6).
 *
 * Reset clears the sandbox's *experiments*, not its baseline: a reset deletes
 * every `PolicyVersion` with `status = 'draft'`, and nothing else. Concretely,
 * after a reset:
 *
 * - **drafts are gone** — the versions the optimizer accepted, the editor saved,
 *   or the contract test created in `db-control` no longer exist;
 * - **the active baseline policy survives** — the `Policy` row and the version
 *   its `activeVersionId` points at are untouched, so the sandbox comes back at
 *   the seeded baseline policy instead of needing a control-plane reseed. This is
 *   the documented behavior: reset does not seed policies, so it must not delete
 *   the policy it cannot recreate;
 * - **archived versions survive too** — they are the activation history of the
 *   baseline, and the lifecycle treats them as terminal records; deleting them
 *   would rewrite history the diff/compare screens read;
 * - a `Policy` row is never deleted, so a policy whose drafts were its only
 *   versions remains as a policy with no live version. That cannot happen with
 *   the seeded baseline (a policy is created together with its active version and
 *   the demo has no policy-create route), and keeping the row is the safe side of
 *   the choice: a reset must not drop control-plane identity it cannot restore.
 *
 * `DELETE` on `PolicyVersion` cannot disturb the pointer: the active row is
 * excluded by the `status` filter, and the FK from the pointer is `ON DELETE SET
 * NULL` anyway, so even a corrupt baseline pointing at a draft would end up with
 * a null pointer instead of a dangling id.
 *
 * The store is reached with `pg`, not the generated Prisma client: admin
 * maintenance must not depend on a client generated into a gitignored directory.
 */

import { createLazyPool, type LazyPool } from "../stores.js";

/** One connection is enough: a single `DELETE`. */
const RESET_POOL_SIZE = 1;

/** Waits for an in-flight activation/draft write to commit. */
const RESET_QUERY_TIMEOUT_MS = 30_000;

/** The draft purge seam the reset depends on. */
export interface ControlDraftResetter {
  /** Delete every draft version and report how many were removed. */
  clearDrafts(): Promise<number>;
  close(): Promise<void>;
}

export interface ControlDraftResetterOptions {
  /** `CONTROL_DATABASE_URL`; `undefined` fails the purge when it runs. */
  controlDatabaseUrl: string | undefined;
}

/** Draft versions only: the active baseline and its archived history stay. */
export const DELETE_DRAFT_VERSIONS_SQL = `DELETE FROM "PolicyVersion" WHERE "status" = 'draft'`;

/**
 * Create the control-store draft clearer.
 *
 * The pool is created on first use, so a service with a missing control URL
 * still boots; the purge fails when it runs and the reset reports a 500.
 */
export function createControlDraftResetter(
  options: ControlDraftResetterOptions,
): ControlDraftResetter {
  const pool: LazyPool = createLazyPool(
    "control",
    "CONTROL_DATABASE_URL",
    options.controlDatabaseUrl,
    { max: RESET_POOL_SIZE, queryTimeoutMs: RESET_QUERY_TIMEOUT_MS },
  );

  return {
    async clearDrafts(): Promise<number> {
      const result = await pool.get().query(DELETE_DRAFT_VERSIONS_SQL);
      return result.rowCount ?? 0;
    },
    close: () => pool.close(),
  };
}
