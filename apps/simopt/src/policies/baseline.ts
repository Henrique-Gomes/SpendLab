/**
 * The seeded baseline policy identity (split task 7.1; version metadata in
 * `version-policy-metadata`).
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
 *
 * Since `version-policy-metadata`, `Policy.name` is the stable policy identity
 * and the baseline version carries its own version name/description. The old
 * policy description and the old version note are gone: the version name and
 * description are the documented labels a migrated baseline is repaired to by
 * the next `npm run db:seed:simopt` run.
 */

/** The pre-split policy identity; the dashboard and e2e resolve it by id. */
export const BASELINE_POLICY_ID = "pol_corp_spend";

/** The stable policy name, set at creation/seed and never changed by versions. */
export const BASELINE_POLICY_NAME = "Corporate spend policy";

/** The pre-split baseline version id. */
export const BASELINE_VERSION_ID = "pv_baseline";

/** The baseline is version 1, as it was in the pre-split seed. */
export const BASELINE_VERSION_NUMBER = 1;

/** The documented baseline version label. */
export const BASELINE_VERSION_NAME = "Baseline";

/** The documented baseline version description. */
export const BASELINE_VERSION_DESCRIPTION = "Baseline policy for corporate spend.";
