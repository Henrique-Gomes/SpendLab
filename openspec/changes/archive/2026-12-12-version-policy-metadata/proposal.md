# Proposal

## Why

The policy name and description live on `Policy`, but the fixed-form editor only edits the configuration. A draft cannot have its own label or description; the only path is a separate Rename button that renames the policy and every version. The `Policy` table can hold multiple policies, so each policy needs a stable identity name; the draft needs its own version metadata alongside the config.

## What Changes

- Keep `Policy.name` as the stable policy identity. Remove `Policy.description`; add `PolicyVersion.name` (version label, required, 1–80) and `PolicyVersion.description` (optional, at most 500), and fold the existing `PolicyVersion.note` into the version description.
- Add version name/description fields to the fixed-form policy editor above the limits and rules. The stable policy name is shown with the form, not edited as a version field. Saving creates a named version with the configuration and metadata; the version page/history and the compare screen show them.
- The active version supplies the policy's **version label and description**, while the policy's stable name remains `Policy.name`. Activating a draft updates the active version label/description, not the policy name. The policy list/detail/dashboard show the stable policy name plus the active version metadata.
- Remove the policy-level Rename button and `PATCH /api/policies/:id`. The archived `edit-policy-name` requirement is removed; the stable policy name is set at policy creation/seed, not by a rename flow.
- The version create endpoint accepts version `name`/`description`; policy list/detail responses include the stable policy name and version metadata; the seed baseline and optimizer-accepted draft set explicit version defaults; the operator can edit the version metadata in the editor.
- Backfill existing versions from the policy description and note. The config hash continues to exclude version metadata. No evaluation, simulation, optimizer algorithm, or config schema change.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `policy-management`: remove policy-level rename; add version metadata, editor fields, stable-policy-plus-active-version display, and version-history/compare metadata; update the immutability, activation, saving, and editor requirements.
- `dashboard`: the dashboard shows the stable policy name and the active version's label/description.
- `policy-optimization`: accepting creates a version with a name/description; it still does not activate.

## Impact

- Control schema and migration (`db-control`): keep `Policy.name`, remove `Policy.description`; add `PolicyVersion.name` and `description`, fold `PolicyVersion.note` into `description`.
- Policy service/API, seed baseline, optimizer accept, web editor/version page/policy detail/list/dashboard/compare, and the e2e.
- Tests, docs, and removal of the archived `edit-policy-name` requirement.
- No change to policy config, config hash, evaluation, simulation, optimizer search, ledger, queue, or ClickHouse.
