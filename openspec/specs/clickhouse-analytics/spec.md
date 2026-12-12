# clickhouse-analytics Specification

## Purpose

Stores derived policy feature rows in ClickHouse and defines the FINAL read, batched ingest, parity, reset, and health semantics that follow the service split.

## Requirements

### Requirement: Analytics feature rows live in ClickHouse

The analytics store SHALL be a ClickHouse service with a `policy_feature_rows` table using `ReplacingMergeTree`, ordered by `(feature_version, transaction_id)`, and a `transaction_outcomes` replica table. The feature table SHALL contain policy inputs and risk-engine fields but SHALL NOT contain `risk_outcome`, `outcome_source`, `label_matured_at`, or `risk_type`. The outcome replica SHALL use dedupe/`FINAL` by outcome id and transaction id.

#### Scenario: Table layout is present

- **WHEN** the stack starts from an empty volume
- **THEN** both the feature and outcome tables exist with the documented engines/keys

#### Scenario: One logical row per transaction

- **WHEN** a transaction is stored for a feature version
- **THEN** it has at most one logical feature row for that `(feature_version, transaction_id)` key

#### Scenario: Labels are low-cardinality strings

- **WHEN** an outcome is stored
- **THEN** its source/outcome/risk-type strings are low-cardinality in the outcome replica

### Requirement: Reads deduplicate with FINAL

Every read of feature rows and outcome rows for simulation, optimization, evaluation, and the decision table SHALL use ClickHouse `FINAL` or an equivalent deterministic dedupe. The read SHALL join the deduped feature and outcome views.

#### Scenario: Duplicate insert appears once

- **WHEN** the same feature or outcome row is inserted twice and read with `FINAL`
- **THEN** it appears once

#### Scenario: No read bypasses dedupe

- **WHEN** a simulation or optimization reads rows
- **THEN** both feature and outcome queries apply `FINAL` or an equivalent dedupe

### Requirement: Consumer inserts batches idempotently

The ingestion consumer SHALL process ordered micro-batches and insert feature rows and outcome rows in batches; redelivery SHALL collapse by the feature key or outcome id. Unknown schema versions and invalid payloads SHALL be dropped without failing the process, and no retry, outbox, or DLQ SHALL be added.

#### Scenario: Redelivery collapses

- **WHEN** an event is consumed twice
- **THEN** the store still has one logical feature/outcome row

#### Scenario: Invalid payload is dropped

- **WHEN** an event has an unknown schema version or invalid payload
- **THEN** the consumer ignores it and continues

#### Scenario: Loss remains acceptable

- **WHEN** an event is never delivered
- **THEN** the gap remains and no retry is scheduled

### Requirement: Parity after drain

After a complete drain, ClickHouse feature rows SHALL match the reference feature rows (without labels), outcome rows SHALL match the reference outcomes, the row count SHALL be 30,010, the ledger fingerprint SHALL match, and the documented review, bad-approval, deny, and review-cost numbers SHALL hold through the derived label view.

#### Scenario: Rows match the reference

- **WHEN** the seeded event stream is drained
- **THEN** `FINAL` feature rows and outcome rows match their references

#### Scenario: Count and fingerprint match

- **WHEN** parity is checked
- **THEN** the feature count is 30,010 and the ledger fingerprint is `63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb`

#### Scenario: Documented numbers hold

- **WHEN** the seeded baseline is simulated and optimized
- **THEN** the documented review, bad-approval, deny, and review-cost numbers hold

### Requirement: Reset and health use ClickHouse

Reset SHALL truncate the ClickHouse feature and outcome tables and clear control-store drafts; health and data summary SHALL probe ClickHouse and report transaction/outcome watermarks, processed counts, row counts, and lags. The ledger and queue stores SHALL keep their own reset steps.

#### Scenario: Reset empties the analytics store

- **WHEN** an operator resets the sandbox
- **THEN** feature and outcome tables are truncated and draft policy versions are gone

#### Scenario: Health reports ClickHouse

- **WHEN** one of the simulator/optimizer's stores is unreachable
- **THEN** its health endpoint returns 503 with an error

#### Scenario: Caught-up pipeline is visible

- **WHEN** every published event has been consumed
- **THEN** both lags are zero and ClickHouse counts match ledger totals

### Requirement: Analytics store is rebuildable

The ClickHouse store SHALL be derived and rebuildable from the ledger event stream/source tables. The change SHALL NOT introduce dataset snapshots, dataset versions, or cross-store transactions.

#### Scenario: Re-drain rebuilds the store

- **WHEN** the analytics tables are emptied and the ledger is drained/replayed
- **THEN** the same reference rows are rebuilt

#### Scenario: No snapshot artifact exists

- **WHEN** the sandbox is seeded or reset
- **THEN** no dataset snapshot or ClickHouse backup artifact is created

### Requirement: Transaction outcomes are replicated in ClickHouse

`clickhouse.transaction_outcomes` SHALL be the analytics replica of the Postgres source, appended by the `OutcomeObserved` consumer and read with dedupe/`FINAL`. The read path SHALL join it to feature rows to derive labels and SHALL report the outcome watermark/lag.

#### Scenario: Outcome replica receives the event

- **WHEN** an `OutcomeObserved` event is consumed
- **THEN** its outcome is appended to the replica exactly once

#### Scenario: Read joins outcomes

- **WHEN** a simulation or optimization reads feature rows
- **THEN** it obtains the corresponding outcomes from the replica to derive labels

#### Scenario: Outcome lag is visible

- **WHEN** outcome events remain unconsumed
- **THEN** health and data summary report positive outcome lag
