# Spec Delta

## MODIFIED Requirements

### Requirement: Dashboard identifies the active policy

The dashboard SHALL show the stable policy name, the active version's version name and description, the version number, status, and configuration hash, along with the four limit values and the near-cap band. The stable policy name SHALL come from the policy; the version name/description SHALL come from the active version. It SHALL provide links to open the policy and run a simulation.

#### Scenario: Active version is visible

- **WHEN** the dashboard loads
- **THEN** the stable policy name, the active version's version name/description, version, status, and hash are visible

#### Scenario: Limits are visible

- **WHEN** the dashboard loads
- **THEN** the per-transaction, employee-monthly, department-monthly, and near-cap values are shown

#### Scenario: Version metadata follows activation

- **WHEN** a different version becomes active
- **THEN** the dashboard displays that version's version name/description while the stable policy name is unchanged
