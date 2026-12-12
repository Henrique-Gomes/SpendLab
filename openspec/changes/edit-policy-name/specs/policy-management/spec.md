# Spec Delta

## ADDED Requirements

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
