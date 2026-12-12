# ledger-ingestion Specification

## Purpose

Receives transactions in the ledger, persists them, and propagates fire-and-forget events to the simulator/optimizer, which maintains a derived, lossy analytics view with an explicit watermark.

## Requirements

### Requirement: Transaction intake persists before publishing

`POST /transactions` SHALL accept a non-empty batch of transactions, validate each row, persist accepted rows and referenced master data in the ledger database, and return 201 with accepted and rejected counts. An empty or malformed batch SHALL return 400. Persistence SHALL commit before any event is published.

#### Scenario: Accepted batch is stored

- **WHEN** a client posts a valid batch
- **THEN** the rows are persisted and the response reports the accepted count

#### Scenario: Invalid batch is rejected

- **WHEN** a client posts a malformed transaction
- **THEN** the system returns 400 and persists nothing

#### Scenario: Commit precedes publish

- **WHEN** events are published for a batch
- **THEN** every event corresponds to an already-committed row

### Requirement: Events are published fire-and-forget

After commit, the ledger SHALL publish one `TransactionCreated` event per transaction to a Postgres-backed queue without waiting for consumers. A publish failure SHALL NOT roll back the transaction or fail the request. There SHALL be no outbox, relay, automatic retry, dead-letter queue, or backoff.

#### Scenario: Event is published after commit

- **WHEN** a transaction batch commits
- **THEN** one event per accepted transaction is enqueued

#### Scenario: Publish failure is accepted

- **WHEN** enqueueing fails after a successful commit
- **THEN** the request still succeeds and the event may be lost

#### Scenario: No retry machinery exists

- **WHEN** an event is not consumed
- **THEN** no automatic retry, redelivery policy, or dead-letter handling occurs

### Requirement: Event envelope is versioned

Each event SHALL be a `TransactionCreated` v1 envelope containing `schemaVersion`, `eventId`, `publishedAt`, and the transaction: identity, occurrence time, amount and currency, employee and department identity, merchant identity, category, country, story flag, and the outcome label and risk-engine score fields. Label fields SHALL travel in the payload and SHALL NOT enter policy context.

#### Scenario: Envelope carries the transaction

- **WHEN** an event is published
- **THEN** it contains the versioned envelope and every field needed to build a feature row

#### Scenario: Labels stay out of evaluation

- **WHEN** the consumer stores an event
- **THEN** outcome label fields are persisted for metrics only and never passed to the evaluator

### Requirement: Consumption is idempotent and loss-tolerant

The consumer SHALL upsert feature rows by `transactionId`, so duplicate deliveries leave exactly one row. It SHALL drop unknown schema versions and invalid payloads without failing the process. Missing events SHALL leave permanent gaps. Loss and duplication SHALL NOT surface as failures to the sender.

#### Scenario: Duplicate delivery produces one row

- **WHEN** the same event is consumed twice
- **THEN** exactly one feature row exists for that transaction

#### Scenario: Unknown version is dropped

- **WHEN** an event carries an unsupported schema version
- **THEN** the consumer ignores it and continues processing

#### Scenario: Dropped event leaves a gap

- **WHEN** an event is never delivered
- **THEN** the analytics row is missing and no error is raised to the sender

### Requirement: Ingest watermark and lag are observable

The simulator/optimizer SHALL expose the last processed event time, processed event count, feature-row count, and lag relative to the ledger totals in health and data-summary responses. Lag SHALL be zero once the pipeline is caught up.

#### Scenario: Fresh ingest shows lag

- **WHEN** events were published but not yet consumed
- **THEN** health and summary report positive lag

#### Scenario: Caught-up pipeline reports zero lag

- **WHEN** every published event has been consumed
- **THEN** lag is zero and analytics counts match the ledger totals

### Requirement: Deterministic seed loads the ledger

The seed SHALL generate the documented 30,010 transactions deterministically (seed 1337, feature version `features-v1`, 2025 window) and load them through the ledger ingest path, publishing events. The ledger-side fingerprint SHALL remain `63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb`. After a complete drain, analytics rows SHALL match the reference feature rows.

#### Scenario: Seed reproduces ledger totals

- **WHEN** the seed loads an empty ledger
- **THEN** it creates 30,010 transactions and the documented fingerprint

#### Scenario: Analytics reaches parity

- **WHEN** the seed's events are fully drained
- **THEN** the analytics feature rows match the reference rows exactly

### Requirement: Reset is an orchestrated two-service operation

Reset SHALL purge queued events, truncate the analytics tables, and clear control-store drafts before truncating and reseeding the ledger, then republish events, and SHALL report a summary. A failure at any step SHALL return 500.

#### Scenario: Reset restores the baseline

- **WHEN** an operator resets the sandbox
- **THEN** ledger counts, analytics rows, and fingerprint match a fresh seed and drafts are gone

#### Scenario: Reset failure is visible

- **WHEN** a service fails during reset
- **THEN** the operation returns 500 with a reset error

### Requirement: Explicit drain processes queued events synchronously

The simulator/optimizer SHALL expose an explicit drain operation that processes all currently queued events before returning and reports the processed count and resulting lag. Drain SHALL be the deterministic readiness seam for the golden path. There SHALL be no polling contract, progress endpoint, or cancel operation.

#### Scenario: Drain clears the queue

- **WHEN** the drain operation runs with queued events
- **THEN** it processes them and returns the processed count with zero lag

#### Scenario: Drain is not a job lifecycle

- **WHEN** a client inspects the API
- **THEN** there is no run id, progress, status URL, or cancel operation

### Requirement: Master data is readable for the transaction builder

`GET /master-data` SHALL return the ledger's departments, employees, and merchants with the fields needed to build a transaction: IDs, names, department, seniority, country, merchant category/country, and approved-vendor status. The endpoint SHALL be read-only, unauthenticated in the sandbox, and SHALL return 503 when the ledger database is unavailable. It SHALL NOT expose credentials or mutate master data.

#### Scenario: Seeded master data is listed

- **WHEN** a client reads `/master-data` after seeding
- **THEN** the seeded departments, employees, and merchants are returned with the transaction-builder fields

#### Scenario: The listing is read-only

- **WHEN** the transaction builder reads master data
- **THEN** no employee, merchant, or department is created or modified by the read

#### Scenario: Database failure is visible

- **WHEN** the ledger database is unavailable
- **THEN** the endpoint returns 503 with the stable error envelope
