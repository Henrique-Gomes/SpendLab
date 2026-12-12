/**
 * The seeded baseline policy identity (split task 7.1).
 *
 * The pre-split web seed created `pol_corp_spend` / `pv_baseline` together with
 * the dataset. The split moves the policy to `db-control`, where
 * `npm run db:seed:simopt` writes it from the drained analytics rows
 * (`src/seed/control-policy.ts`). Two callers need the identity:
 *
 * - the seed, which creates the policy, version, and pointer;
 * - the control-store reset (`src/admin/control.ts`), which deletes every
 *   non-baseline version and re-points the policy at `pv_baseline`, so a reset
 *   after an activation really returns the sandbox to the seeded baseline.
 *
 * It lives in its own module so the admin path imports the constants without
 * loading the seed (domain evaluation, label loading, metrics) or the Prisma
 * control client.
 */

/** The pre-split policy identity; the dashboard and e2e resolve it by id. */
export const BASELINE_POLICY_ID = "pol_corp_spend";

/** The documented policy name. */
export const BASELINE_POLICY_NAME = "Corporate spend policy";

/** The documented policy description. */
export const BASELINE_POLICY_DESCRIPTION = "Baseline policy for corporate spend.";

/** The pre-split baseline version id. */
export const BASELINE_VERSION_ID = "pv_baseline";

/** The baseline is version 1, as it was in the pre-split seed. */
export const BASELINE_VERSION_NUMBER = 1;

/** The note the pre-split seed stored on the baseline version. */
export const BASELINE_VERSION_NOTE = "Seeded baseline";
