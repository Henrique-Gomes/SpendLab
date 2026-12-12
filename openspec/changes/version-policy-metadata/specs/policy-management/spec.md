# Spec Delta

## REMOVED Requirements

### Requirement: Policy name is editable

**Reason**: The policy name is the stable policy identity; the policy-level PATCH endpoint and Rename control are removed. Drafts get their own version name/description in the editor instead.

**Migration**: The stable policy name is set at policy creation/seed. Set a new version's name and description in the fixed-form version editor; the policy name does not change.

## MODIFIED Requirements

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

## ADDED Requirements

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
