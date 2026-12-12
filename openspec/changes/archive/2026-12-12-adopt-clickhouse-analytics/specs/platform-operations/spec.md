# Spec Delta

## MODIFIED Requirements

### Requirement: Compose starts the demo deterministically

Docker Compose SHALL provide `db-ledger` on host port 5433, `db-queue` on host port 5434, `db-control` on host port 5435, ClickHouse on host port 8123, a one-shot init service that applies the ledger and control Prisma migration chains, bootstraps the ClickHouse feature table, and seeds through the ledger, and ledger, simulator/optimizer, and web services. Init SHALL exit successfully before ledger and simulator/optimizer serve traffic, and both SHALL be healthy before web serves traffic.

#### Scenario: Clean start succeeds

- **WHEN** the stack starts from an empty volume
- **THEN** all stores become healthy, init migrates, bootstraps, and seeds, the services become healthy, and web serves the app

#### Scenario: Web does not migrate

- **WHEN** the web service starts
- **THEN** it does not run migrations, bootstraps, or seeding itself

#### Scenario: Init seeds through the ledger

- **WHEN** the init service seeds the sandbox
- **THEN** it loads transactions through the ledger ingest path and publishes their events

#### Scenario: ClickHouse is ready

- **WHEN** the stack starts
- **THEN** ClickHouse is healthy and the feature table exists before simopt serves traffic

### Requirement: Health reports database and dataset

Each service SHALL expose `GET /health`. The ledger SHALL return 200 with `{ ok: true }`, its database status, queue status, and seeded totals. The simulator/optimizer SHALL return 200 with `{ ok: true }`, its control database and ClickHouse statuses, dataset metadata, ingest watermark, and lag. Either service SHALL return 503 with `{ ok: false, error }` when one of its stores is unreachable.

#### Scenario: Healthy stack

- **WHEN** all stores are reachable
- **THEN** each health endpoint returns 200 with its status, dataset metadata, watermark, and lag

#### Scenario: Database failure

- **WHEN** a service's store query fails
- **THEN** its health endpoint returns 503 with an error message

#### Scenario: Ingest lag is visible

- **WHEN** events remain queued
- **THEN** the simulator/optimizer health reports positive lag

#### Scenario: ClickHouse failure is visible

- **WHEN** the ClickHouse probe fails
- **THEN** the simulator/optimizer returns 503 without crashing

### Requirement: Commands cover development and verification

The project SHALL expose commands for development, production build, production start, verification, end-to-end checking, database migration, ClickHouse bootstrap, and seeding for all stores. Verification SHALL run lint, unit tests, and a production build for every workspace. The end-to-end command SHALL include an explicit ingestion drain before its assertions.

#### Scenario: Verification command

- **WHEN** an operator runs the verification command
- **THEN** lint, unit tests, and the production build run for every workspace

#### Scenario: Seeding command

- **WHEN** an operator runs the seed command
- **THEN** the deterministic dataset and baseline policy are loaded through the ledger

#### Scenario: E2E drains ingestion

- **WHEN** the end-to-end command runs
- **THEN** it drains queued events and asserts zero lag before evaluating results

#### Scenario: ClickHouse bootstrap

- **WHEN** an operator bootstraps the analytics store
- **THEN** the ClickHouse feature table is created idempotently

### Requirement: Golden path is executable end to end

The end-to-end command SHALL reset the sandbox across services (purge the queue, truncate the ClickHouse table and control-store drafts, truncate and reseed the ledger), drain ingestion to zero lag, run a simulation, run the optimizer, accept the candidate as a draft, compare the versions, simulate the draft, and reset again. A failure at any step SHALL fail the command.

#### Scenario: E2E completes

- **WHEN** the application is running and the end-to-end command executes
- **THEN** every step completes and the command exits successfully

#### Scenario: E2E is ready before asserting

- **WHEN** the command reaches an assertion that depends on ingested data
- **THEN** it has already drained the queue and observed zero lag

#### Scenario: E2E resets afterward

- **WHEN** the end-to-end command finishes
- **THEN** the sandbox is back at the seeded baseline

### Requirement: Runtime decisions are deterministic

For the same feature version, analytics state (ClickHouse rows after `FINAL` dedupe or the watermark), policy version, and cutoff, simulation and optimization SHALL produce identical decisions and metrics regardless of when the request runs. Results SHALL identify the analytics state used.

#### Scenario: Same inputs produce the same decisions

- **WHEN** a simulation is repeated with unchanged ClickHouse rows and policy
- **THEN** the decisions and metrics are identical

#### Scenario: Reproducibility survives a restart

- **WHEN** a service restarts and the same request is sent against the same analytics state
- **THEN** the result is unchanged

#### Scenario: Stale analytics is explicit

- **WHEN** the pipeline lags and a simulation runs
- **THEN** the result reports the watermark and lag, and decisions are based on the rows present

#### Scenario: FINAL dedupe is part of the state

- **WHEN** duplicate rows exist before a merge
- **THEN** the deduplicated `FINAL` view is the state used for decisions
