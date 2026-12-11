# Spec Delta

## MODIFIED Requirements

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

## REMOVED Requirements

### Requirement: New versions are drafts

**Reason**: Activation is now supported; the lifecycle is specified by the new requirements below. The old requirement forbids the activation endpoint.

**Migration**: Draft-on-save and the seeded active version are preserved by "Version lifecycle"; clients call the new activation endpoint instead of treating drafts as terminal.

## ADDED Requirements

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
