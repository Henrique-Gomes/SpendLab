# platform-operations Specification

## Purpose

Keeps the demo runnable as one application and one Postgres database with deterministic, verifiable startup, health reporting, and command-line checks.

## Requirements

### Requirement: Deployment is a web UI, two services, and separate stores

The system SHALL run as a Next.js web UI, a ledger service, and a simulator/optimizer service, backed by four independent stores: a ledger database, a queue database, a control database, and an analytics database. The ledger database SHALL own the authoritative `transaction_outcomes`; the analytics database SHALL own its replica. It SHALL NOT require a worker pool for simulation or optimization, a run record, progress tracking, or cancellation.

#### Scenario: Only the app and database are required

- **WHEN** the demo starts
- **THEN** the web UI, ledger, simulator/optimizer, and the four stores are the only long-running services

#### Scenario: No worker is present

- **WHEN** an operator inspects the running stack
- **THEN** there is no worker processing simulation or optimization jobs and no run table

#### Scenario: Queue carries ingestion only

- **WHEN** an operator inspects the queue
- **THEN** its messages are `TransactionCreated` and `OutcomeObserved` events

### Requirement: Compose starts the demo deterministically

Docker Compose SHALL provide `db-ledger` on host port 5433, `db-queue` on host port 5434, `db-control` on host port 5435, ClickHouse on host port 8123, a one-shot init service that applies the ledger/control migrations and the outcome table, bootstraps the ClickHouse feature/outcome tables, and seeds through the ledger, and ledger, simulator/optimizer, and web services. Both services SHALL be healthy before web serves traffic.

#### Scenario: Clean start succeeds

- **WHEN** the stack starts from an empty volume
- **THEN** stores become healthy, init migrates/bootstraps/seeds, services become healthy, and web serves

#### Scenario: Web does not migrate

- **WHEN** the web service starts
- **THEN** it does not run migrations, bootstraps, or seeding itself

#### Scenario: Init seeds through the ledger

- **WHEN** the init service seeds the sandbox
- **THEN** it loads transactions/outcomes through the ledger paths and publishes their events

#### Scenario: ClickHouse is ready

- **WHEN** the stack starts
- **THEN** ClickHouse is healthy and both analytics tables exist before simopt serves traffic

### Requirement: Health reports database and dataset

Each service SHALL expose `GET /health`. The ledger SHALL return its database/queue status and seeded totals including outcomes. The simulator/optimizer SHALL return its control/ClickHouse statuses, dataset metadata, transaction and outcome watermarks, and lags. Either service SHALL return 503 when one of its stores is unreachable.

#### Scenario: Healthy stack

- **WHEN** all stores are reachable
- **THEN** each health endpoint returns its status, dataset metadata, watermarks, and lags

#### Scenario: Database failure

- **WHEN** a service's store query fails
- **THEN** its health endpoint returns 503 with an error

#### Scenario: Ingest lag is visible

- **WHEN** transaction or outcome events remain queued
- **THEN** the simulator/optimizer health reports the corresponding positive lag

#### Scenario: ClickHouse failure is visible

- **WHEN** the ClickHouse probe fails
- **THEN** the simulator/optimizer returns 503 without crashing

### Requirement: Commands cover development and verification

The project SHALL expose commands for development, production build/start, verification, end-to-end checking, database migration, ClickHouse bootstrap, and seeding. Verification SHALL run lint, tests, and production builds for every workspace. The end-to-end command SHALL include an explicit ingestion drain before assertions.

#### Scenario: Verification command

- **WHEN** an operator runs the verification command
- **THEN** lint, tests, and production builds run for every workspace

#### Scenario: Seeding command

- **WHEN** an operator runs the seed command
- **THEN** the deterministic transactions/outcomes and baseline policy are loaded through the ledger

#### Scenario: E2E drains ingestion

- **WHEN** the end-to-end command runs
- **THEN** it drains transaction/outcome events and asserts zero lag before evaluating results

#### Scenario: ClickHouse bootstrap

- **WHEN** an operator bootstraps the analytics store
- **THEN** the feature and outcome tables are created idempotently

### Requirement: API errors use a stable envelope

Invalid API input SHALL return 400 with a stable error object containing a code, message, and optional details. Missing resources SHALL return 404, unseeded or insufficient data SHALL return 422, and unexpected failures SHALL return 500. Clients SHALL be able to branch on the code without parsing prose.

#### Scenario: Validation error

- **WHEN** a client sends an invalid payload
- **THEN** the response is 400 and includes a stable error code and message

#### Scenario: Unexpected failure

- **WHEN** a handler throws an unexpected error
- **THEN** the response is 500 with a stable error code

### Requirement: No background execution or retries

Simulation and optimization SHALL run in the request. The system SHALL NOT use background jobs, automatic retries, a dead-letter queue, an outbox, or automatic backoff for run execution. Ingestion and outcome events SHALL be fire-and-forget; loss is accepted and SHALL NOT be retried. A failure SHALL surface to the caller, who may re-run the request.

#### Scenario: A failed request fails visibly

- **WHEN** a simulation or optimization handler fails
- **THEN** the caller receives an error and no hidden retry is scheduled

#### Scenario: Ingestion loss is not retried

- **WHEN** a transaction/outcome event is lost
- **THEN** no outbox, retry, or backoff recovers it; the gap remains until reset/replay

#### Scenario: Re-run is the recovery path

- **WHEN** an operator wants to recover from a failure
- **THEN** the operator re-runs the request

### Requirement: Golden path is executable end to end

The end-to-end command SHALL reset across services, drain transaction/outcome ingestion to zero lag, run simulation, run the optimizer, accept a draft, compare/simulate it, record and verify an outcome feedback path, and reset again. A failure at any step SHALL fail the command.

#### Scenario: E2E completes

- **WHEN** the application is running and the end-to-end command executes
- **THEN** every step completes and the command exits successfully

#### Scenario: E2E is ready before asserting

- **WHEN** the command reaches an assertion that depends on ingested data
- **THEN** it has already drained transaction/outcome events and observed zero lag

#### Scenario: E2E resets afterward

- **WHEN** the end-to-end command finishes
- **THEN** the sandbox is back at the seeded baseline

### Requirement: Runtime decisions are deterministic

For the same feature version, analytics state (feature and outcome rows after `FINAL` dedupe or the watermarks), policy version, and cutoff, simulation and optimization SHALL produce identical decisions and metrics. Results SHALL identify both analytics states used.

#### Scenario: Same inputs produce the same decisions

- **WHEN** a simulation is repeated with unchanged feature/outcome rows and policy
- **THEN** the decisions and metrics are identical

#### Scenario: Reproducibility survives a restart

- **WHEN** a service restarts and the same request is sent against the same analytics state
- **THEN** the result is unchanged

#### Scenario: Stale analytics is explicit

- **WHEN** transaction or outcome ingestion lags
- **THEN** the result reports the watermarks/lags and decisions use the rows present

#### Scenario: FINAL dedupe is part of the state

- **WHEN** duplicate feature/outcome rows exist before a merge
- **THEN** the deduplicated `FINAL` views are the state used for decisions
