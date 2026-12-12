# Tasks

## 1. Atomic endpoint

- [ ] 1.1 Add a control-store create-and-activate transaction: archive the current active, insert the new version with status `active`, and move `Policy.activeVersionId` in one transaction; preserve config hash/metrics and leave existing versions untouched.
- [ ] 1.2 Add the service method and `POST /api/policies/:id/versions/activate` route using the same version-create validation and metric computation as the draft path; return 201 `{ version, policy }`; map invalid payload to 400, unknown policy to 404, store failures to 503/500. Include version name/description when the metadata capability is present.
- [ ] 1.3 Test successful create+activate, previous active archived, exactly one active, invalid payload with no version/pointer change, unknown policy, and the unchanged draft endpoint.

## 2. Editor action

- [ ] 2.1 Add Save and Activate to `PolicyEditor` alongside Save as new draft; require confirmation, disable while saving, show service errors, and redirect to the new active version on success. Keep the draft action/redirect unchanged.
- [ ] 2.2 Add render/interaction tests for both actions and the success/failure branches; verify the form payload matches the current version-create contract.

## 3. E2E, docs, and verification

- [ ] 3.1 Extend the golden path: save and activate from the version editor, assert the new active version and archived previous active, assert the dashboard/simulator default follows it, verify the optimizer/draft path still does not activate, and reset.
- [ ] 3.2 Update the README/docs; run `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`, `openspec validate --all`, and the golden path. Rebuild simopt/web if needed and verify the live editor.

## Workflow follow-up

- Archive this change with `openspec-archive-change` after review and a green verification run.
