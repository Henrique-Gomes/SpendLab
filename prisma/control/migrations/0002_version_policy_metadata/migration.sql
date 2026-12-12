-- Version metadata on policy versions (version-policy-metadata).
--
-- `Policy.name` stays the stable policy identity. Descriptions move from the
-- policy to its versions: `PolicyVersion.name` becomes the required version
-- label and `PolicyVersion.description` the optional version description, which
-- folds the old `PolicyVersion.note` into the version narrative. The old
-- `Policy.description` and `PolicyVersion.note` columns are dropped after the
-- backfill.
--
-- Backfill rules (deterministic, no config/metric rewrite):
--   * version name: the trimmed old note when it is non-empty, otherwise the
--     stable label `Version <n>` derived from the version number;
--   * version description: the trimmed old policy description when non-empty,
--     otherwise the trimmed old note (when non-empty), otherwise NULL.
--
-- Existing configuration, configuration hash, status, stored metrics, and the
-- policy's stable name are never touched.

-- 1. Add the new columns, nullable so the backfill can run before NOT NULL.
ALTER TABLE "PolicyVersion" ADD COLUMN "name" TEXT;
ALTER TABLE "PolicyVersion" ADD COLUMN "description" TEXT;

-- 2. Backfill from the per-version note and the policy-level description. The
--    note is the closest per-version label an old row has; the policy
--    description is the closest per-version description.
UPDATE "PolicyVersion" AS pv
SET
  "name" = COALESCE(
    NULLIF(BTRIM(pv."note"), ''),
    'Version ' || pv."version"::text
  ),
  "description" = COALESCE(
    NULLIF(BTRIM(p."description"), ''),
    NULLIF(BTRIM(pv."note"), '')
  )
FROM "Policy" AS p
WHERE p."id" = pv."policyId";

-- 3. A version label is required from now on.
ALTER TABLE "PolicyVersion" ALTER COLUMN "name" SET NOT NULL;

-- 4. Remove the columns the new model replaces.
ALTER TABLE "Policy" DROP COLUMN "description";
ALTER TABLE "PolicyVersion" DROP COLUMN "note";
