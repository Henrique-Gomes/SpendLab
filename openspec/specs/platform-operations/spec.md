# platform-operations Specification

## Purpose

Keeps the demo runnable as one application and one Postgres database with deterministic, verifiable startup, health reporting, and command-line checks.

## Requirements

### Requirement: Deployment is one app and one database

The system SHALL run as one Next.js application and one Postgres database. It SHALL NOT require a worker process, a queue, an external cache, a message broker, or a service split.

#### Scenario: Only the app and database are required

- **WHEN** the demo starts
- **THEN** the application and Postgres are the only long-running services

#### Scenario: No worker is present

- **WHEN** an operator inspects the running stack
- **THEN** there is no worker service and no queue schema requirement

### Requirement: Compose starts the demo deterministically

Docker Compose SHALL provide a Postgres service on host port 5433, a one-shot init service that applies migrations and seeds the dataset, and a standalone web service. The init service SHALL exit successfully before the web service serves traffic.

#### Scenario: Clean start succeeds

- **WHEN** the stack starts from an empty volume
- **THEN** the database becomes healthy, init exits successfully, and the web service serves the app

#### Scenario: Web does not migrate

- **WHEN** the web service starts
- **THEN** it does not run migrations or seeding itself

### Requirement: Health reports database and dataset

`GET /api/health` SHALL return 200 with `{ ok: true, database: "up", dataset }` when the database is reachable, including the feature version, fingerprint, row count, and last transaction time. It SHALL return 503 with `{ ok: false, error }` when the database is unreachable.

#### Scenario: Healthy stack

- **WHEN** the database is reachable
- **THEN** the health endpoint returns 200 and the dataset metadata

#### Scenario: Database failure

- **WHEN** the database query fails
- **THEN** the health endpoint returns 503 with an error message

### Requirement: Commands cover development and verification

The project SHALL expose commands for development, production build, production start, verification, end-to-end checking, database migration, and seeding. Verification SHALL run lint, unit tests, and a production build.

#### Scenario: Verification command

- **WHEN** an operator runs the verification command
- **THEN** lint, unit tests, and the production build run in sequence

#### Scenario: Seeding command

- **WHEN** an operator runs the seed command
- **THEN** the deterministic dataset and baseline policy are loaded

### Requirement: API errors use a stable envelope

Invalid API input SHALL return 400 with a stable error object containing a code, message, and optional details. Missing resources SHALL return 404, unseeded or insufficient data SHALL return 422, and unexpected failures SHALL return 500. Clients SHALL be able to branch on the code without parsing prose.

#### Scenario: Validation error

- **WHEN** a client sends an invalid payload
- **THEN** the response is 400 and includes a stable error code and message

#### Scenario: Unexpected failure

- **WHEN** a handler throws an unexpected error
- **THEN** the response is 500 with a stable error code

### Requirement: No background execution or retries

Simulation and optimization SHALL run in the request. The system SHALL NOT use background jobs, automatic retries, a dead-letter queue, an outbox, or automatic backoff. A failure SHALL surface to the caller, who may re-run the request.

#### Scenario: A failed request fails visibly

- **WHEN** a simulation or optimization handler fails
- **THEN** the caller receives an error response and no hidden retry is scheduled

#### Scenario: Re-run is the recovery path

- **WHEN** an operator wants to recover from a failure
- **THEN** the operator re-runs the request

### Requirement: Golden path is executable end to end

The end-to-end command SHALL reset the sandbox, run a simulation, run the optimizer, accept the candidate as a draft, compare the versions, simulate the draft, and reset again. A failure at any step SHALL fail the command.

#### Scenario: E2E completes

- **WHEN** the application is running and the end-to-end command executes
- **THEN** every step completes and the command exits successfully

#### Scenario: E2E resets afterward

- **WHEN** the end-to-end command finishes
- **THEN** the sandbox is back at the seeded baseline

### Requirement: Runtime decisions are deterministic

For the same seed, policy version, feature version, and cutoff, simulation and optimization SHALL produce identical decisions and metrics, regardless of when the request runs.

#### Scenario: Same inputs produce the same decisions

- **WHEN** a simulation is repeated with unchanged data and policy
- **THEN** the decisions and metrics are identical

#### Scenario: Reproducibility survives a restart

- **WHEN** the application restarts and the same request is sent
- **THEN** the result is unchanged
