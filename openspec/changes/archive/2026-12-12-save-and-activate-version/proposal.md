# Proposal

## Why

The version editor's save action creates a draft; making it live is a separate trip to the policy screen, where the operator must find the draft and activate it. The user wants to save the form and apply it to the live policy in one action.

## What Changes

- Add a **Save and Activate** action to the fixed-form version editor alongside **Save as new draft**. It confirms because it changes the live policy, submits the current version-create payload, and redirects to the policy/version showing the new active version.
- Add `POST /api/policies/:id/versions/activate`: it validates the same payload as the version-create endpoint, creates exactly one new version **already active**, archives the current active version, and updates the policy's active pointer in one control transaction. It returns 201 with the new version and updated policy; a failure creates no version and changes no pointer.
- Preserve the existing draft path: `POST /api/policies/:id/versions` still creates a draft, and `POST /api/policies/:id/activate` still activates an existing draft. The optimizer accept still creates a draft and never activates.
- When the `version-policy-metadata` change is present, the Save and Activate payload includes the version name/description like the draft endpoint; the action creates a new version and does not overwrite an existing one.
- No database schema, config, evaluation, simulation, or optimizer algorithm change. The previous active version is archived and the new version is the only active version, exactly as the existing activation lifecycle requires.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `policy-management`: the version editor offers Save and Activate; a new endpoint creates and activates one new version atomically.

## Impact

- Simopt: policy service/store (a create-and-activate control transaction) and a new route alongside the existing version-create and activation routes.
- Web: `PolicyEditor` gets the new action, confirmation, error handling, and success redirect.
- Tests and e2e cover save-and-activate, previous-active archival, one-active invariants, validation failures, and the unchanged draft path. No schema or migration.

## Non-Goals

- No automatic activation from the optimizer.
- No overwriting or editing an existing version; the action creates a new immutable version.
- No change to the draft endpoint, the existing-draft activation endpoint, the version lifecycle, config schema, or policy evaluation.
- No auth/approval flow; the confirmation is the sandbox's operator guard.
