# Spec Delta

## ADDED Requirements

### Requirement: The version editor offers Save and Activate

The fixed-form version editor SHALL offer a Save and Activate action alongside Save as new draft. The action SHALL require confirmation, submit the current version-create payload (including version name and description when that capability is present) to `POST /api/policies/:id/versions/activate`, and on success redirect to the policy/version showing the new active version. It SHALL show the error and remain on the editor on failure. The existing Save as new draft action SHALL remain unchanged.

#### Scenario: Save and Activate is available

- **WHEN** an operator opens the policy version editor
- **THEN** both Save as new draft and Save and Activate are available

#### Scenario: Activation requires confirmation

- **WHEN** the operator chooses Save and Activate
- **THEN** the system asks for confirmation before creating or activating anything

#### Scenario: Success shows the new active version

- **WHEN** Save and Activate succeeds
- **THEN** the editor redirects to the policy/version with the new active version visible

#### Scenario: Failure stays on the editor

- **WHEN** Save and Activate fails
- **THEN** the editor shows the error and no draft is silently created

#### Scenario: Draft path remains

- **WHEN** the operator chooses Save as new draft
- **THEN** the existing draft behavior is unchanged

### Requirement: Save and Activate creates one active version atomically

`POST /api/policies/:id/versions/activate` SHALL validate the current version-create payload, create exactly one new version with status `active`, archive the current active version, and update the policy's active pointer in one control transaction, returning 201 with the new version and updated policy. It SHALL NOT modify an existing version or create an intermediate draft.

#### Scenario: Save and Activate creates the active version

- **WHEN** a valid payload is posted to the Save and Activate endpoint
- **THEN** one new active version is created with the submitted configuration/metadata and the policy points to it

#### Scenario: Previous active is archived

- **WHEN** Save and Activate creates a new active version
- **THEN** the previous active version becomes archived in the same control transaction

#### Scenario: Exactly one active version

- **WHEN** Save and Activate succeeds
- **THEN** the policy has exactly one active version and its active pointer names it

#### Scenario: Dashboard and simulator follow the new active version

- **WHEN** Save and Activate succeeds
- **THEN** the dashboard and simulator's default policy version use the new active version

### Requirement: Save and Activate failures have no side effects

An invalid payload SHALL return 400, an unknown policy 404, and a store failure 503/500. On failure no version SHALL be created and the active pointer SHALL be unchanged. The existing draft-create and existing-draft activation endpoints and the optimizer's draft accept SHALL remain unchanged.

#### Scenario: Invalid payload creates nothing

- **WHEN** the payload is invalid or the policy does not exist
- **THEN** the endpoint returns the validation/404 error, creates no version, and leaves the active pointer unchanged

#### Scenario: Store failure creates nothing

- **WHEN** the control or analytics store fails during Save and Activate
- **THEN** the endpoint returns 503/500 and no version or pointer change exists

#### Scenario: Existing draft path is unchanged

- **WHEN** the optimizer accepts a candidate or an operator saves a draft
- **THEN** the existing version endpoint still creates a draft and does not activate it
