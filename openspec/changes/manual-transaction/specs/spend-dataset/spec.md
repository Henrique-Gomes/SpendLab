# Spec Delta

## ADDED Requirements

### Requirement: Manual transactions use the live ingest path

A transaction created by the data-screen builder SHALL be persisted in `db-ledger` and published as a `TransactionCreated` v1 event like any other transaction. After consumption it SHALL have exactly one `PolicyFeatureRow`, appear in analytics counts and any subsequent simulation/evaluation that selects it, and be removed by reset. Its labels SHALL default to `unknown`/`pending` unless the intake payload supplies them; it SHALL NOT be counted as clean or bad.

#### Scenario: Manual transaction produces one feature row

- **WHEN** the seeded stack receives a manual transaction and the event is consumed
- **THEN** the analytics store has one feature row for its transaction id and the counts increase by one

#### Scenario: Manual transaction is available to simulation

- **WHEN** a simulation selects the feature version and range that include the manual transaction
- **THEN** it evaluates that row against the explicitly selected policy version

#### Scenario: Labels are not fabricated

- **WHEN** the manual transaction is created without label fields
- **THEN** its stored outcome is unknown/pending and label-dependent metrics do not count it as clean or bad

#### Scenario: Reset removes the manual row

- **WHEN** the sandbox is reset
- **THEN** the manual transaction and its feature row are removed with the rest of the seeded state
