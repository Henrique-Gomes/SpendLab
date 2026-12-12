# Design

## Context

The fixed-form editor posts to `POST /api/policies/:id/versions`, which creates a draft and redirects to the policy detail. Activation is a separate `POST /api/policies/:id/activate` for an existing draft, available from the policy/version screens. The control store already has `createPolicyVersion` and `activateVersion`; both write in the control database. The editor does not currently have a combined save-and-activate path.

## Goals / Non-Goals

**Goals:**

- Let the operator save the current form and make it live in one confirmed action.
- Keep version immutability: the action creates a new version, never rewrites one.
- Make create+activate atomic so there is no orphan draft or partial active pointer.
- Keep the existing draft and existing-draft activation behavior unchanged.

**Non-Goals:**

- No optimizer auto-activation or changes to the optimizer accept flow.
- No new DB schema; the control store already holds status and the active pointer.
- No change to config validation, policy evaluation, simulation, or optimizer search.
- No auth/approval workflow; the confirmation is the guard in this sandbox.

## Decisions

### New endpoint rather than an `activate` flag on the draft endpoint

Add `POST /api/policies/:id/versions/activate` with the same version-create payload. The existing `POST /api/policies/:id/versions` keeps its draft semantics and the optimizer accept keeps using it. A separate endpoint keeps the draft contract explicit and avoids modifying the shared version-create requirement (which the active `version-policy-metadata` change also touches); the new endpoint can share the service's validation and metrics code.

Alternatives: add `activate: true` to the version-create body (changes the existing contract and the draft requirement); call create then activate from the client (two transactions, an orphan draft if activation fails); reuse `POST /api/policies/:id/activate` for a not-yet-created version (it only accepts an existing draft).

### One control transaction creates, archives, and points

The service validates the payload and computes the full-dataset metrics before the control write. The control store then runs one transaction: archive the current active version, insert the new version with status `active`, and update `Policy.activeVersionId` to the new version. The response is 201 with `{ version, policy }`; the version's config hash/metrics and the previous version's data are unchanged. If validation/metrics/write fails, no version and no pointer change exist; there is no intermediate draft.

Alternatives: create a draft, then call activation (two writes and a visible orphan if the second fails); update the current version in place (violates immutability); add a database trigger (hidden logic and harder tests).

### The editor has two explicit actions

`PolicyEditor` keeps Save as new draft and adds Save and Activate. The new action confirms, disables while saving, posts the current payload to the new endpoint, shows service errors, and on success redirects to the policy/version with the new active version. The form payload includes version name/description when the `version-policy-metadata` change is applied; without it, the current config/metadata payload is used. The existing draft button and redirect remain.

Alternatives: replace Save as new draft with the new action (removes the safe draft workflow); add a confirmation modal with a required checkbox (more UI than the existing activation confirmation needs).

### Existing paths and the active lifecycle

The existing activation endpoint remains for activating a previously saved draft; the policy detail/version Activate controls remain. The optimizer accept remains a draft and never auto-activates. The new action uses the same one-active invariant: the previous active is archived and the new version is active, so the dashboard and simulator defaults follow it.

## Risks / Trade-offs

- **Accidental live change** → the action requires confirmation, and the form still offers Save as new draft.
- **Duplicate create logic** → share validation and metric computation with the draft path; the only difference is the control transaction's status/pointer.
- **Failure semantics** → metrics are computed before the transaction; a metrics failure creates no version. The control transaction is all-or-nothing.
- **Version metadata change** → if `version-policy-metadata` is applied after this change, the new endpoint must accept and store the same name/description payload as the draft endpoint; the shared service keeps them aligned.
- **Multiple policies** → the endpoint is scoped by policy id; the stable policy name and active pointer belong to that policy.

## Migration Plan

1. Add the service/store create-and-activate path and the new route; test validation, one-active/archival, and failure atomicity.
2. Add the editor action with confirmation, error handling, and redirect; test the two buttons and the success/failure branches.
3. Extend the e2e to save and activate, assert the previous active is archived and the dashboard/simulator use the new version, then reset; verify the draft path still creates a draft.
4. Update docs, run lint/typecheck/tests/build, and exercise the live editor. No schema migration.
