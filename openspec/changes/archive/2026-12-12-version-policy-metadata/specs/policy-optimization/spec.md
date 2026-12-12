# Spec Delta

## MODIFIED Requirements

### Requirement: Accepting creates one draft

Accepting a candidate SHALL post the candidate configuration plus a version name (1–80 characters) and an optional version description to the policy version endpoint and create exactly one draft version with that metadata. The default version name and description SHALL be explicit, and the operator SHALL be able to change them in the fixed-form editor by creating a new version. The stable policy name SHALL remain unchanged. Accepting SHALL NOT activate the draft, create a second version, or call an optimizer accept endpoint.

#### Scenario: Accept creates a draft

- **WHEN** the operator accepts a feasible candidate
- **THEN** one new draft version is created from the candidate configuration with a version name and description

#### Scenario: Accept does not activate

- **WHEN** the draft is created
- **THEN** the active version and the baseline version remain unchanged

#### Scenario: Draft metadata is editable

- **WHEN** the operator opens the created draft
- **THEN** its version name and description are visible and the editor can save a new version with different metadata
