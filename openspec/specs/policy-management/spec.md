# policy-management Specification

## Purpose

Lets a finance operator inspect versioned spending policies, save a draft from a fixed-form editor, and compare versions without mutating history.

## Requirements

### Requirement: Policy versions are immutable

Each policy version SHALL retain its version number, configuration, configuration hash, optional note, and optional stored metrics for the lifetime of the policy. Its status SHALL change only through activation. Editing a policy SHALL create a new version and SHALL NOT modify an existing version.

#### Scenario: Saving a change creates a new version

- **WHEN** an operator saves a policy change
- **THEN** the system creates a new version with the next version number and leaves prior versions unchanged

#### Scenario: Existing version is not rewritten

- **WHEN** an operator opens an existing version
- **THEN** the system displays its stored configuration and hash without mutating it

#### Scenario: Activation changes status only

- **WHEN** a draft version is activated
- **THEN** its configuration, configuration hash, note, and stored metrics are unchanged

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

`POST /api/policies/:id/activate` SHALL accept a required `versionId`, set that draft active, archive the current active version, and update the policy's active pointer in one transaction, returning 200 with the updated policy. The version's configuration, hash, note, and stored metrics SHALL NOT change.

#### Scenario: Activation succeeds

- **WHEN** a client posts a draft version id for an existing policy
- **THEN** the response is 200 and the policy's active version is that draft

#### Scenario: Previous active is archived

- **WHEN** a draft is activated while another version is active
- **THEN** the previous active version becomes archived

#### Scenario: Version data is unchanged

- **WHEN** a draft is activated
- **THEN** its configuration, hash, note, and stored metrics are unchanged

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

The version endpoint SHALL validate the configuration, create one draft version, and return 201 with the created version. An invalid configuration SHALL return 400 and an unknown policy SHALL return 404. On success the system SHALL compute full-dataset metrics and store them on the version.

#### Scenario: Valid draft is created

- **WHEN** a client posts a valid configuration to a policy's version endpoint
- **THEN** the system returns 201 with a new draft version and stored metrics

#### Scenario: Invalid draft is rejected

- **WHEN** a client posts an invalid configuration
- **THEN** the system returns 400 and creates no version

#### Scenario: Unknown policy is rejected

- **WHEN** a client posts to a policy id that does not exist
- **THEN** the system returns 404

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

The policy editor SHALL present the four limits, near-cap percentage, rule toggles and numeric thresholds, blocked categories, and approved-vendor bypass as fixed form controls. It SHALL NOT offer a generic condition builder or add/remove controls for rules.

#### Scenario: Editor shows fixed controls

- **WHEN** an operator opens the policy editor
- **THEN** the editor shows the documented fields as fixed controls

#### Scenario: No rule builder is offered

- **WHEN** an operator looks for a way to add a custom condition
- **THEN** no such control exists in the editor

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

### Requirement: Policy name is editable

`PATCH /api/policies/:id` SHALL accept a `name` of 1–80 trimmed characters and update the policy name, returning 200 with the updated policy. The name SHALL be policy-level metadata: no policy version SHALL be created, activated, or modified. An invalid name SHALL return 400 and an unknown policy SHALL return 404.

#### Scenario: Rename succeeds

- **WHEN** a client sends a valid name to an existing policy
- **THEN** the response is 200 and the policy name is updated

#### Scenario: Invalid name is rejected

- **WHEN** the name is empty or longer than 80 characters after trimming
- **THEN** the system returns 400 and the policy is unchanged

#### Scenario: Version history is unchanged

- **WHEN** a policy is renamed
- **THEN** its versions, configuration hashes, active pointer, and metrics are unchanged

#### Scenario: The new name is visible

- **WHEN** an operator refreshes the policy detail, policy list, or dashboard after renaming
- **THEN** the new name is displayed
