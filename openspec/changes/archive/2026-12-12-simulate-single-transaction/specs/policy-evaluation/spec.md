# Spec Delta

## ADDED Requirements

### Requirement: Hypothetical transaction evaluation

`POST /api/evaluate` SHALL accept a policy version id and a complete policy context covering every evaluator input. It SHALL return the decision, every check, and the policy version metadata, without creating a feature row or transaction. Labels and risk-score fields SHALL NOT be accepted or read. Invalid payloads SHALL return 400 and unknown versions 404.

#### Scenario: Hypothetical transaction is evaluated

- **WHEN** a client posts a valid context and policy version
- **THEN** the response contains the action, reason, evaluations, matched hits, and policy version

#### Scenario: Context covers the evaluator inputs

- **WHEN** a client posts a context
- **THEN** identity, occurrence time, amount and currency, employee and department attributes, merchant attributes, approved-vendor, spend aggregates, counts, z-score, and flags are validated

#### Scenario: Nothing is persisted

- **WHEN** a hypothetical evaluation completes
- **THEN** no transaction or feature row is created

#### Scenario: Labels are not accepted

- **WHEN** the payload includes outcome labels or risk-score fields
- **THEN** the evaluator ignores or rejects them and the decision remains label-blind

#### Scenario: Invalid request is rejected

- **WHEN** the context is malformed or the policy version does not exist
- **THEN** the endpoint returns 400 or 404
