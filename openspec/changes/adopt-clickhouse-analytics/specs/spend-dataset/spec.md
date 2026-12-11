# Spec Delta

## MODIFIED Requirements

### Requirement: Reset truncates and reseeds

Reset SHALL purge queued events, truncate the ClickHouse feature table, and clear control-store drafts, then truncate and reseed the ledger through the ingest path and republish its events, restoring ledger counts, ClickHouse rows after a drain, fingerprint, and baseline policy. A successful reset SHALL return 200 with a summary; a failure SHALL return 500.

#### Scenario: Reset restores the baseline

- **WHEN** an operator resets the sandbox and drains ingestion
- **THEN** the ledger and ClickHouse counts, fingerprint, and draft state match a fresh seed

#### Scenario: Reset removes drafts

- **WHEN** an operator resets the sandbox
- **THEN** draft policy versions are gone

#### Scenario: Reset failure is visible

- **WHEN** the seed or a service reset step fails
- **THEN** the operation returns 500 with a reset-failure error

### Requirement: Dataset generation is deterministic

The seed SHALL use a fixed pseudo-random generator and fixed dates, never `Math.random` or `Date.now`. The same seed and feature version SHALL produce identical ledger rows, counts, and fingerprint. After a complete drain, the ClickHouse feature rows, queried with `FINAL` dedupe, SHALL match the reference feature rows exactly.

#### Scenario: Regeneration is identical

- **WHEN** the seed runs twice from scratch
- **THEN** both runs produce the same ledger fingerprint and row count

#### Scenario: Analytics parity after drain

- **WHEN** the seeded event stream is fully drained
- **THEN** the ClickHouse rows queried with `FINAL` match the reference feature rows

#### Scenario: No wall-clock input

- **WHEN** the seed runs on different days
- **THEN** the generated transaction timestamps and metrics are unchanged
