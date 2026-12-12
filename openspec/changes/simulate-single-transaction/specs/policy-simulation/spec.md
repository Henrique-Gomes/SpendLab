# Spec Delta

## ADDED Requirements

### Requirement: Single-transaction builder

The simulator SHALL provide a builder that lets an operator choose a policy version and every policy input, derive hour, day of week, and weekend from the occurrence timestamp, evaluate the hypothetical transaction, and display the action, reason, and full check list. The builder SHALL NOT persist the transaction or require a stored feature row, and its result SHALL be discarded on reload.

#### Scenario: Operator builds and evaluates

- **WHEN** the operator fills the form and submits it
- **THEN** the screen shows the action, reason, and every check for that input

#### Scenario: Time fields are derived

- **WHEN** the operator chooses an occurrence timestamp
- **THEN** the hour, day of week, and weekend flag are derived from it

#### Scenario: The builder is stateless

- **WHEN** the operator reloads after an evaluation
- **THEN** the hypothetical result is gone and no row was written

#### Scenario: Builder is reachable

- **WHEN** the operator opens the simulator
- **THEN** a link to the single-transaction builder is available
