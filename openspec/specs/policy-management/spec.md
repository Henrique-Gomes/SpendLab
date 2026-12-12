# policy-management Specification

## Purpose

Lets a finance operator inspect versioned spending policies, save a draft from a fixed-form editor, and compare versions without mutating history.

## Requirements

### Requirement: Policy versions are immutable

Each policy version SHALL retain its version number, version name, version description, configuration, configuration hash, and optional stored metrics for the lifetime of the policy. Its status SHALL change only through activation. Editing a policy SHALL create a new version and SHALL NOT modify an existing version. The version name and description SHALL be metadata, not configuration, and SHALL be excluded from the configuration hash. The policy's stable name SHALL remain on the policy and SHALL NOT be copied or versioned.

#### Scenario: Saving a change creates a new version

- **WHEN** an operator saves a policy change
- **THEN** the system creates a new version with the next version number, the submitted version name/description, and leaves prior versions unchanged

#### Scenario: Existing version is not rewritten

- **WHEN** an operator opens an existing version
- **THEN** the system displays its stored version name, description, configuration, and hash without mutating it

#### Scenario: Activation changes status only

- **WHEN** a draft version is activated
- **THEN** its version name, description, configuration, configuration hash, and stored metrics are unchanged, and the policy name is unchanged

#### Scenario: Version metadata is stored with the version

- **WHEN** a version is created with a name and description
- **THEN** the version name/description are stored on that version while the stable policy name remains on the policy row

### Requirement: Version lifecycle

A policy SHALL have at most one active version. New versions SHALL be created as drafts; the seeded baseline SHALL be active. Activation SHALL set a draft active and the previously active version archived in one transaction. Archived versions SHALL be terminal.

#### Scenario: New version is a draft

- **WHEN** a version is saved
- **THEN** its status is `draft`

#### Scenario: Seeded baseline is active

- **WHEN** the sandbox is seeded
- **THEN** the seeded baseline version is active

#### Scenario: One active version

- **WHEN** a draft is activated
- **THEN** it becomes the only active version for its policy

#### Scenario: Archived is terminal

- **WHEN** a version is archived
- **THEN** it cannot be activated again

### Requirement: Activation endpoint

`POST /api/policies/:id/activate` SHALL accept a required `versionId`, set that draft active, archive the current active version, and update the policy's active pointer in one transaction, returning 200 with the updated policy. The version's name, description, configuration, hash, and stored metrics SHALL NOT change; the policy's stable name SHALL NOT change.

#### Scenario: Activation succeeds

- **WHEN** a client posts a draft version id for an existing policy
- **THEN** the response is 200 and the policy's active version is that draft

#### Scenario: Previous active is archived

- **WHEN** a draft is activated while another version is active
- **THEN** the previous active version becomes archived

#### Scenario: Version data is unchanged

- **WHEN** a draft is activated
- **THEN** its version name, description, configuration, hash, and stored metrics are unchanged, and the policy name is unchanged

### Requirement: Activation validation

The activation endpoint SHALL return 404 for an unknown policy or version and 400 when the version is not a draft or belongs to another policy. Activating the already-active version SHALL return 200 without changes.

#### Scenario: Unknown resource is rejected

- **WHEN** the policy or version does not exist
- **THEN** the system returns 404

#### Scenario: Non-draft is rejected

- **WHEN** the version is archived or otherwise not a draft
- **THEN** the system returns 400

#### Scenario: Cross-policy version is rejected

- **WHEN** the version belongs to another policy
- **THEN** the system returns 400

#### Scenario: Already active is idempotent

- **WHEN** the requested version is already active for the policy
- **THEN** the system returns 200 without changing statuses

### Requirement: Activation controls

The policy detail and version screens SHALL offer an Activate action for draft versions with a confirmation. The active version SHALL not offer activation, and archived versions SHALL display an archived badge. The dashboard and simulator SHALL use the active version.

#### Scenario: Draft offers activation

- **WHEN** an operator views a draft version
- **THEN** an Activate action is available with a confirmation

#### Scenario: Active and archived states

- **WHEN** an operator views the policy screens
- **THEN** the active version offers no activation and archived versions show an archived badge

#### Scenario: Dashboard and simulator follow the active version

- **WHEN** a version is activated
- **THEN** the dashboard and the simulator's default selection use it

### Requirement: Policy configuration is a fixed schema

The policy configuration SHALL contain a schema version, USD currency, UTC timezone, four monetary limits, a near-cap percentage, seven rule groups, a blocked-category list, and an approved-vendor bypass. It SHALL NOT accept arbitrary conditions, user-defined rule trees, or structural additions.

#### Scenario: Fixed fields are accepted

- **WHEN** a client submits a configuration containing the documented fields
- **THEN** the system accepts it after validation

#### Scenario: Structural extension is rejected

- **WHEN** a client submits a configuration with an unknown rule shape or an extra condition tree
- **THEN** the system rejects the configuration as invalid

### Requirement: Configuration values are bounded

The system SHALL enforce bounds on every numeric policy value. Per-transaction cap SHALL be 10,000–500,000 cents; employee monthly cap 100,000–20,000,000 cents; department monthly cap 500,000–500,000,000 cents; employee-category monthly cap 50,000–5,000,000 cents; near-cap percentage 0.01–0.5; velocity limits 1–50 in 24 hours and 1–200 in 7 days; duplicate threshold 1–10; outlier z-score 1–5; blocked categories at most 12.

#### Scenario: Out-of-range value is rejected

- **WHEN** a client submits a per-transaction cap below 10,000 cents
- **THEN** the system rejects the configuration with a validation error

#### Scenario: Boundary value is accepted

- **WHEN** a client submits a per-transaction cap of 10,000 cents
- **THEN** the system accepts the configuration

### Requirement: Saving a version validates and records metrics

The version endpoint SHALL validate the configuration, the version name (1–80 trimmed characters), and the optional version description (at most 500 characters), create one draft version with them, and return 201 with the created version. An invalid configuration, version name, or version description SHALL return 400 and an unknown policy SHALL return 404. On success the system SHALL compute full-dataset metrics and store them on the version.

#### Scenario: Valid draft is created

- **WHEN** a client posts a valid configuration and version metadata to a policy's version endpoint
- **THEN** the system returns 201 with a new draft version, its version name/description, and stored metrics

#### Scenario: Invalid draft is rejected

- **WHEN** a client posts an invalid configuration, an empty version name, or an overlong version description
- **THEN** the system returns 400 and creates no version

#### Scenario: Unknown policy is rejected

- **WHEN** a client posts to a policy id that does not exist
- **THEN** the system returns 404

#### Scenario: Version name is required

- **WHEN** a client omits the version name
- **THEN** the system returns 400 and creates no version

### Requirement: Versions can be compared structurally

The compare endpoint SHALL return leaf-level differences between two versions of the same policy. Each difference SHALL include the path, before value, after value, direction (`tighter`, `looser`, or `neutral`), and a human-readable label. Comparing an unknown version SHALL return 404.

#### Scenario: Tightening a limit is reported

- **WHEN** a client compares a version with a lower per-transaction cap to the version with the higher cap
- **THEN** the difference direction is `tighter`

#### Scenario: Loosening a rule is reported

- **WHEN** a client disables a review rule in the later version
- **THEN** the difference direction is `looser`

#### Scenario: Unknown version is rejected

- **WHEN** a client compares a version number that does not exist
- **THEN** the system returns 404

### Requirement: The editor exposes only fixed fields

The policy editor SHALL present the stable policy name as read-only context, the version name and version description, the four limits, near-cap percentage, rule toggles and numeric thresholds, blocked categories, and approved-vendor bypass as fixed form controls. It SHALL NOT offer a generic condition builder or add/remove controls for rules.

#### Scenario: Editor shows fixed controls

- **WHEN** an operator opens the policy editor
- **THEN** the editor shows the stable policy name, version name/description, and the documented configuration fields as fixed controls

#### Scenario: No rule builder is offered

- **WHEN** an operator looks for a way to add a custom condition
- **THEN** no such control exists in the editor

#### Scenario: Version metadata fields are in the fixed form

- **WHEN** an operator names a new draft
- **THEN** the version name/description are edited in the same form as the configuration and saved with the new version

### Requirement: Compare reports metric deltas

The compare screen SHALL report, for the `from` (baseline) and `to` versions, the review rate, bad-approval rate, false-rejection rate, deny rate, and review cost with the delta between them. Rate deltas SHALL be shown in percentage points as `+/- y pp vs baseline (x%)`, where `x` is the baseline value. Review cost SHALL show the absolute and relative delta against the baseline cost.

#### Scenario: A rate increases

- **WHEN** the `to` review rate is higher than the `from` rate
- **THEN** the screen shows a positive delta in percentage points and the baseline percentage

#### Scenario: A rate decreases

- **WHEN** the `to` bad-approval rate is lower than the `from` rate
- **THEN** the screen shows a negative delta in percentage points and the baseline percentage

#### Scenario: No change is explicit

- **WHEN** a metric is equal in both versions
- **THEN** the delta reads `0.0 pp` rather than being omitted

#### Scenario: Missing metrics are handled

- **WHEN** either version has no stored metrics
- **THEN** the panel reports the missing metrics instead of rendering a fake delta

#### Scenario: Cost delta is explicit

- **WHEN** both versions have review cost metrics
- **THEN** the panel shows the absolute and relative cost delta

### Requirement: Policy version metadata is versioned

Each `PolicyVersion` SHALL store a required version name and an optional version description alongside its configuration. The version name SHALL be 1–80 characters after trimming; the version description SHALL be at most 500 characters. They SHALL be returned with the version, shown on the version page and version history, and changed only by creating a new version. The `Policy` row SHALL retain its stable name and SHALL NOT store a policy description. The configuration hash SHALL exclude the version metadata.

#### Scenario: Version metadata is created

- **WHEN** a version is created from the editor or optimizer
- **THEN** its version name and description are stored on the version and returned with it

#### Scenario: Metadata is immutable

- **WHEN** an operator wants to change a version's name or description
- **THEN** they create a new version; the existing version and its config hash are unchanged

#### Scenario: Invalid metadata is rejected

- **WHEN** the version name is empty or over 80 characters, or the version description is over 500 characters
- **THEN** the version is rejected with 400

#### Scenario: Policy name is not version metadata

- **WHEN** a new version is created with a different version name
- **THEN** the policy's stable name is unchanged

### Requirement: Policy display combines the stable name and active version metadata

The policy list, policy detail, and dashboard SHALL display the stable policy name together with the active version's version name and description. Activating a draft SHALL update the active version label/description but SHALL NOT change the policy name. Drafts and history entries SHALL display their own version metadata. The policy id SHALL remain the stable identity; no policy-level Rename action or `PATCH /api/policies/:id` endpoint SHALL exist, and the stable policy name is set at policy creation/seed.

#### Scenario: Stable policy name is shown with the active version

- **WHEN** an operator opens the policy list, policy detail, or dashboard
- **THEN** the stable policy name and the active version's version name/description are visible

#### Scenario: Activation changes version metadata only

- **WHEN** a draft with a different version name is activated
- **THEN** the policy display shows the new active version's name/description while the stable policy name is unchanged

#### Scenario: Draft keeps its own metadata

- **WHEN** a draft is created with its own version name and description
- **THEN** the version history shows that metadata before activation

#### Scenario: No policy-level rename exists

- **WHEN** an operator looks for a Rename control or PATCH endpoint
- **THEN** neither exists; version metadata is edited in the version editor and the stable policy name is set at policy creation/seed

#### Scenario: Multiple policies remain distinguishable

- **WHEN** the control store holds more than one policy
- **THEN** each policy's stable name identifies it while each active version supplies its own version metadata

### Requirement: Version history and compare show metadata

The policy detail version history and the compare screen SHALL show each version's version name and description alongside its version number and status, while showing the stable policy name as the policy context. The structural diff SHALL remain configuration-only; version metadata SHALL be visible as version information, not as a policy-config diff.

#### Scenario: History shows version metadata

- **WHEN** an operator opens the policy detail
- **THEN** every version row shows its version name and description alongside the stable policy name

#### Scenario: Compare shows version metadata

- **WHEN** an operator compares two versions
- **THEN** the from/to labels include their version names and descriptions while the diff remains configuration-only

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
