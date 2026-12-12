# Spec Delta

## MODIFIED Requirements

### Requirement: Dashboard shows dataset status

The dashboard SHALL show the ledger transaction, employee, and merchant counts, the analytics feature-row count, the dataset window, feature version, fingerprint, and ingest lag. The dataset block SHALL make clear that the feature table is live and derived rather than a snapshot.

#### Scenario: Dataset block matches the seed

- **WHEN** the dashboard loads after seeding and draining
- **THEN** the ledger counts, analytics feature-row count, and fingerprint match the seeded dataset

#### Scenario: Live-table status is visible

- **WHEN** the operator reads the dataset block
- **THEN** it names the feature version and feature-row count

#### Scenario: Pipeline state is visible

- **WHEN** events remain queued
- **THEN** the dataset block reports the ingest lag

### Requirement: Data screen shows feature metadata and reset

The data screen SHALL show ledger transaction, spend, employee, and merchant counts; analytics feature-row count; policy-version count; feature version, seed, last transaction date, fingerprint, seeded date; pipeline state with processed events and lag; and a reset action that warns drafts will be lost and resets both services. Dataset lifecycle behavior SHALL follow the dataset capability.

#### Scenario: Data screen matches the seed

- **WHEN** an operator opens the data screen after seeding and draining
- **THEN** the counts, feature metadata, and pipeline state match the seeded dataset with zero lag

#### Scenario: Reset warning is visible

- **WHEN** the operator views the reset action
- **THEN** the screen states that drafts will be lost

#### Scenario: Pipeline lag is shown

- **WHEN** ingestion is behind
- **THEN** the data screen shows the ledger totals, processed events, and lag
