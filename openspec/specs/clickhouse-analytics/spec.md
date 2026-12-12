# clickhouse-analytics Specification

## Purpose

Stores derived policy feature rows in ClickHouse and defines the FINAL read, batched ingest, parity, reset, and health semantics that follow the service split.

## Requirements

### Requirement: Analytics feature rows live in ClickHouse

The analytics store SHALL be a ClickHouse service with a `policy_feature_rows` table using `ReplacingMergeTree`, ordered by `(feature_version, transaction_id)`, with `DateTime64(3, 'UTC')` timestamps, integer cents, and low-cardinality label strings.

#### Scenario: Table layout is present

- **WHEN** the stack starts from an empty volume
- **THEN** the ClickHouse table exists with the documented engine, ordering key, timestamp type, and cents type

#### Scenario: One logical row per transaction

- **WHEN** a transaction is stored for a feature version
- **THEN** it has at most one logical row for that `(feature_version, transaction_id)` key

#### Scenario: Labels are low-cardinality strings

- **WHEN** a label field is stored
- **THEN** it is written as a low-cardinality string suitable for filtering

### Requirement: Reads deduplicate with FINAL

Every read of feature rows for simulation, optimization, evaluation, and the decision table SHALL use ClickHouse `FINAL` or an equivalent deterministic dedupe, so a transaction appears exactly once even before background merges complete.

#### Scenario: Duplicate insert appears once

- **WHEN** the same feature row is inserted twice and read with `FINAL`
- **THEN** the transaction appears once

#### Scenario: No read bypasses dedupe

- **WHEN** a simulation or optimization reads feature rows
- **THEN** the query applies `FINAL` or an equivalent dedupe

### Requirement: Consumer inserts batches idempotently

The ingestion consumer SHALL process ordered micro-batches and insert feature rows in batches; redelivery SHALL collapse by `(feature_version, transaction_id)`. Unknown schema versions and invalid payloads SHALL be dropped without failing the process, and no retry, outbox, or DLQ SHALL be added.

#### Scenario: Redelivery collapses

- **WHEN** an event is consumed twice
- **THEN** the ClickHouse store still has one logical row for that transaction

#### Scenario: Invalid payload is dropped

- **WHEN** an event has an unknown schema version or invalid payload
- **THEN** the consumer ignores it and continues

#### Scenario: Loss remains acceptable

- **WHEN** an event is never delivered
- **THEN** the gap remains and no retry is scheduled

### Requirement: Parity after drain

After a complete drain of the seeded event stream, ClickHouse rows queried with `FINAL` SHALL match the reference feature rows, the 30,010-row count, the ledger fingerprint, and the documented review, bad-approval, deny, and review-cost numbers.

#### Scenario: Rows match the reference

- **WHEN** the seeded event stream is drained
- **THEN** `FINAL` rows match the reference feature rows exactly

#### Scenario: Count and fingerprint match

- **WHEN** parity is checked
- **THEN** the row count is 30,010 and the ledger fingerprint is `63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb`

#### Scenario: Documented numbers hold

- **WHEN** the seeded baseline is simulated and optimized
- **THEN** the review, bad-approval, deny, and review-cost numbers match the documented values

### Requirement: Reset and health use ClickHouse

Reset SHALL truncate the ClickHouse table and clear control-store drafts; health and data summary SHALL probe ClickHouse and report the last processed event, processed count, feature-row count, and lag relative to the ledger totals. The ledger and queue stores SHALL keep their own reset steps.

#### Scenario: Reset empties the analytics store

- **WHEN** an operator resets the sandbox
- **THEN** the ClickHouse table is truncated and draft policy versions are gone

#### Scenario: Health reports ClickHouse

- **WHEN** one of the simulator/optimizer's stores is unreachable
- **THEN** its health endpoint returns 503 with an error

#### Scenario: Caught-up pipeline is visible

- **WHEN** every published event has been consumed
- **THEN** lag is zero and the ClickHouse row count matches the ledger totals

### Requirement: Analytics store is rebuildable

The ClickHouse store SHALL be derived and rebuildable from the ledger event stream. The change SHALL NOT introduce dataset snapshots, dataset versions, or cross-store transactions.

#### Scenario: Re-drain rebuilds the store

- **WHEN** the analytics table is emptied and the ledger is drained again
- **THEN** the same reference rows are rebuilt

#### Scenario: No snapshot artifact exists

- **WHEN** the sandbox is seeded or reset
- **THEN** no dataset snapshot or ClickHouse backup artifact is created
