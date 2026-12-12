# Tasks

## 1. Control schema and migration

- [x] 1.1 Add `PolicyVersion.name` (required after backfill) and `description` (optional) to the control schema; keep `Policy.name`; remove `Policy.description` and `PolicyVersion.note`. Backfill version name from the old note or a deterministic `Version N` label and description from the policy description/note; set version name NOT NULL. Regenerate the control client and verify migration/validate against a disposable control DB.
- [x] 1.2 Update the baseline seed/test fixtures: stable `Corporate spend policy`; baseline version name/description (for example `Baseline` / `Baseline policy for corporate spend.`); no policy description.

## 2. Policy service and API

- [x] 2.1 Extend the version create input with version `name`/`description`; validate 1–80/500; store them on the version; remove the `note` input; keep config validation, metrics, immutability, and the config hash.
- [x] 2.2 Keep the stable policy name on list/detail and include version metadata; the policy display remains the stable name plus version metadata.
- [x] 2.3 Remove `PATCH /api/policies/:id`, `updatePolicyName`, and the rename schemas/tests; add API tests for version metadata, invalid names/descriptions, stable policy name, and no policy-level name update.
- [x] 2.4 Update the optimizer accept request to send an explicit version name/description; verify one draft is created, the stable policy name is unchanged, and the default is explicit.

## 3. Web

- [x] 3.1 Add version name/description fields to the fixed-form `PolicyEditor` above limits/rules; show the stable policy name as read-only context; validate and submit the version metadata with the config; remove the old generated note.
- [x] 3.2 Remove `RenamePolicy` and its `patchJson` use from the policy detail page; show the stable policy name plus the active version name/description and all version names/descriptions in the history.
- [x] 3.3 Update the policy list, dashboard, version page, compare labels, and simulator/optimizer selectors to show the stable policy name plus version metadata; add render/interaction tests.

## 4. E2E, docs, and verification

- [x] 4.1 Replace the rename e2e step with: create a named version through the editor/API, assert its version metadata in history and the optimizer draft, activate it, assert the version display changes while the policy name is unchanged, and reset to the baseline version metadata.
- [x] 4.2 Update the README/docs/spec text for stable policy names, version metadata, the removed rename, and the migration; run `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`, `openspec validate --all`, and the golden path. Rebuild the simopt/web images and verify the live editor/detail/list/dashboard. *(Verified live against the source stack; images not rebuilt because of disk constraints — rebuild deferred to the operator.)*

## Workflow follow-up

- Archive this change with `openspec-archive-change` after review and a green verification run. The archived `edit-policy-name` requirement is removed by this change.
