# Spec Delta

## MODIFIED Requirements

### Requirement: Events are published fire-and-forget

After commit, the ledger SHALL publish one `TransactionCreated` event per transaction and one `OutcomeObserved` event per outcome to a Postgres-backed queue without waiting for consumers. A publish failure SHALL NOT roll back the committed source row or fail the request. There SHALL be no outbox, relay, automatic retry, dead-letter queue, or backoff.

#### Scenario: Event is published after commit

- **WHEN** a transaction batch commits
- **THEN** one transaction event per accepted transaction is enqueued

#### Scenario: Publish failure is accepted

- **WHEN** enqueueing fails after a successful commit
- **THEN** the request still succeeds and the event may be lost

#### Scenario: No retry machinery exists

- **WHEN** an event is not consumed
- **THEN** no automatic retry, redelivery policy, or dead-letter handling occurs

#### Scenario: Outcome event is published

- **WHEN** an outcome is appended
- **THEN** one `OutcomeObserved` event is enqueued after the source commit

### Requirement: Event envelope is versioned

`TransactionCreated` v1 SHALL contain the transaction fields and risk-engine score fields but SHALL NOT carry outcome labels. `OutcomeObserved` v1 SHALL contain `schemaVersion`, `eventId`, `publishedAt`, and the outcome identity, source, outcome, risk type, observed time, and optional amount. Labels SHALL never enter policy context.

#### Scenario: Envelope carries the transaction

- **WHEN** a transaction event is published
- **THEN** it contains every field needed to build a feature row, without outcome labels

#### Scenario: Outcome envelope carries the observation

- **WHEN** an outcome event is published
- **THEN** it contains the transaction id, source, outcome, risk type, and observed time

#### Scenario: Labels stay out of evaluation

- **WHEN** the consumer stores an outcome
- **THEN** labels are used for metrics only and never passed to the evaluator

### Requirement: Consumption is idempotent and loss-tolerant

The consumer SHALL upsert feature rows by `transactionId` and deduplicate outcome rows by outcome id, so duplicate deliveries leave exactly one row. It SHALL drop unknown schema versions and invalid payloads without failing the process. Missing events SHALL leave permanent gaps. Loss and duplication SHALL NOT surface as failures to the sender.

#### Scenario: Duplicate delivery produces one row

- **WHEN** the same event is consumed twice
- **THEN** exactly one feature or outcome row exists

#### Scenario: Unknown version is dropped

- **WHEN** an event carries an unsupported schema version
- **THEN** the consumer ignores it and continues processing

#### Scenario: Dropped event leaves a gap

- **WHEN** an event is never delivered
- **THEN** the missing analytics row remains and no error is raised to the sender

### Requirement: Ingest watermark and lag are observable

The simulator/optimizer SHALL expose the transaction and outcome watermarks, processed counts, feature/outcome row counts, and lag relative to ledger totals in health and data-summary responses. Both lags SHALL be zero once their pipelines are caught up.

#### Scenario: Fresh ingest shows lag

- **WHEN** events were published but not yet consumed
- **THEN** health and summary report positive transaction/outcome lag as applicable

#### Scenario: Caught-up pipeline reports zero lag

- **WHEN** every published event has been consumed
- **THEN** both lags are zero and analytics counts match ledger totals

### Requirement: Deterministic seed loads the ledger

The seed SHALL generate the documented 30,010 transactions and their outcome observations deterministically (seed 1337, feature version `features-v1`, 2025 window) and load them through the ledger ingest/feedback paths, publishing their events. The ledger-side fingerprint SHALL remain `63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb`.

#### Scenario: Seed reproduces ledger totals

- **WHEN** the seed loads an empty ledger
- **THEN** it creates 30,010 transactions and the documented fingerprint

#### Scenario: Analytics reaches parity

- **WHEN** the seed's events are fully drained
- **THEN** feature rows and outcome rows match their references

### Requirement: Reset is an orchestrated two-service operation

Reset SHALL purge queued events, truncate the analytics feature and outcome tables, clear control-store drafts, truncate and reseed the ledger including outcome rows, republish events, and report a summary. A failure at any step SHALL return 500.

#### Scenario: Reset restores the baseline

- **WHEN** an operator resets the sandbox
- **THEN** ledger counts, feature rows, outcome rows, fingerprint, and drafts match a fresh seed

#### Scenario: Reset failure is visible

- **WHEN** a service fails during reset
- **THEN** the operation returns 500 with a reset error

## ADDED Requirements

### Requirement: Transaction outcomes are stored and published

`db-ledger.transaction_outcomes` SHALL store append-only outcome observations for existing transactions. `POST /transactions/:id/outcomes` SHALL accept the observation, return 201, and publish `OutcomeObserved` v1; invalid payloads SHALL return 400 and unknown transactions 404. The source row SHALL commit before publication.

#### Scenario: Outcome is persisted

- **WHEN** a client posts a valid outcome
- **THEN** one source row is stored and one outcome event is published

#### Scenario: Unknown transaction is rejected

- **WHEN** the transaction id does not exist
- **THEN** the endpoint returns 404 and stores nothing

#### Scenario: Invalid outcome is rejected

- **WHEN** the source, outcome, risk type, or observed time is invalid
- **THEN** the endpoint returns 400 and stores nothing
