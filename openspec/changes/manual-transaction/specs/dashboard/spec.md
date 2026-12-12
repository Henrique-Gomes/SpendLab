# Spec Delta

## ADDED Requirements

### Requirement: Data screen exposes a manual transaction builder

The data screen SHALL offer a transaction builder that selects a seeded employee and merchant, accepts an amount, currency, occurrence time, description, and story flag, generates a transaction id, and submits exactly one transaction through the existing ledger ingest endpoint via the web proxy.

#### Scenario: A transaction can be submitted

- **WHEN** the operator fills the form and submits
- **THEN** one transaction is posted to the ledger and the accepted/rejected response is shown

#### Scenario: Invalid input is rejected

- **WHEN** the form is incomplete or the ledger rejects the payload
- **THEN** the builder shows the validation/ingest error and no transaction is claimed as created

### Requirement: The builder is intake-only

The builder SHALL NOT evaluate a policy, persist a transaction in the web app, or change the ledger's intake rules; it only calls the ledger endpoint.

#### Scenario: No policy is evaluated

- **WHEN** a manual transaction is created
- **THEN** no policy decision is computed or stored; the transaction is only ingested

#### Scenario: No web-side transaction is persisted

- **WHEN** the form is submitted
- **THEN** the transaction exists only in the ledger/analytics stores, not in a web-side record

### Requirement: Manual transaction feedback explains the queue result

The builder SHALL distinguish the ledger's accepted response from the consumer's eventual feature row. It SHALL link to the data pipeline and SHALL state that an accepted transaction is queued fire-and-forget and may briefly show lag. A reset removes the manual transaction and its analytics row.

#### Scenario: The queue is observable

- **WHEN** the transaction is accepted
- **THEN** the builder/data screen shows the pipeline counts and lag, which update as the consumer processes the event

#### Scenario: Accepted but not yet consumed

- **WHEN** the ledger accepts the transaction but the consumer has not applied it
- **THEN** the builder reports the accepted count and visible lag rather than claiming the feature row exists

#### Scenario: Consumed

- **WHEN** the consumer processes the event
- **THEN** the data pipeline shows the new feature row and the reduced lag

#### Scenario: Reset cleans up

- **WHEN** the sandbox is reset
- **THEN** the manual transaction and its feature row are gone
