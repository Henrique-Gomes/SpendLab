# Design

## Context

See `proposal.md` — Why. The shipped code is a single Next.js app whose route handlers and six server components read one Postgres database through Prisma. The pure domain (`src/lib/domain`, `src/lib/optimizer`) has no framework dependencies; `src/lib/seed.ts` generates the 30,010-row dataset and computes feature rows in one batch pass; `scripts/e2e.ts` exercises the HTTP golden path.

Constraints that shape the approach: the deterministic seed fingerprint and documented demo numbers are part of the contract; simulation and optimization remain synchronous; OpenSpec is authoritative, so `AGENTS.md`, `docs/decisions.md`, and `openspec/config.yaml` are updated in the same change; and the local machine's npm config needs `--include=dev`.

## Goals / Non-Goals

**Goals:**

- Introduce the ledger and simulator/optimizer as separate services with a fire-and-forget event pipeline, while preserving the existing HTTP contracts for simulation, optimization, evaluation, and policy management.
- Keep the pure domain and optimizer code unchanged by moving them into shared workspace packages.
- Make analytics derivation reproducible: the canonical seeded event stream must produce the reference feature rows exactly.
- Make pipeline state observable (watermark, lag) and give the golden path a deterministic readiness seam.

**Non-Goals:**

- No run records, progress, cancellation, retries, outbox, DLQ, or automatic backoff.
- No cross-store transactions: the ledger, queue, control store, and ClickHouse are independent, and ingestion loss is accepted.
- No language migration in this change; the services are TypeScript so the extraction is reviewable independently of a later port.
- No activation workflow, auth, or approval inbox; no change to evaluation semantics, policy schema, or optimizer algorithm.

## Decisions

### Three deployables: web, ledger, simopt

`apps/web` keeps the Next.js UI and loses all Prisma/domain imports. `apps/ledger` owns transaction intake and event publication. `apps/simopt` owns the control database, the ClickHouse analytics store, the ingestion consumer, policies, and the synchronous API. The services are Fastify apps: small, conventional, and well represented in model training data, without introducing a second metaframework. npm workspaces hold `packages/domain` and `packages/optimizer` verbatim so unit tests move without modification.

Alternatives: keeping API routes in Next and calling a Python/Java optimizer service (does not extract the ledger); a single service with two entrypoints (queue consumer + API) that still owns all stores (does not separate ownership); adopting a monorepo tool beyond npm workspaces (extra configuration for one package graph).

### Queue has its own Postgres instance

The `TransactionCreated` queue is a `pgboss` schema in a dedicated `db-queue` Postgres instance. The ledger enqueues after commit; simopt's worker connects to `db-queue` only for queue operations, to `db-control` for policy data, and to ClickHouse for feature rows. There is no outbox, so cross-store atomicity is not a goal: a committed transaction whose publish failed is simply lost to analytics. The old co-location rationale (atomic `Run` + job creation, worker status reads from the primary) does not apply because there is no run record, no progress, and no status in the ledger.

Alternatives: pg-boss inside `db-ledger` (rejected: shares a store with no atomicity benefit); `pgmq` (kept as the language-neutral swap if the services stop being TypeScript); RabbitMQ (rejected for this change: another runtime and protocol for a single-producer, seed-burst pipeline whose retries and dead-lettering must be disabled anyway).

### ClickHouse for feature rows, Postgres for policies

Feature rows live in a ClickHouse service (`policy_feature_rows`, `ReplacingMergeTree` ordered by `(feature_version, transaction_id)`, `DateTime64(3, 'UTC')` timestamps, cents as `Int64`, labels as low-cardinality strings). Every analytics read deduplicates with `FINAL`; the consumer inserts batches, so duplicate deliveries collapse to one row. Policy and policy-version CRUD stays in `db-control`, a transactional Postgres, because versions need uniqueness, read-after-write, and transaction semantics that ClickHouse does not provide. Simopt owns both stores; the ledger owns neither.

Alternatives: all analytics in Postgres (rejected: the target architecture asks for a columnar analytics store); policies in ClickHouse (rejected: policy version writes need transactional uniqueness and read-after-write); DuckDB embedded (rejected: single-writer embedded file, Node binding maturity, and it would still need a separate policy Postgres); ReplacingMergeTree without `FINAL` reads (rejected: asynchronous merges would expose duplicate rows and break "one row per transaction").

### Event contract and ordering

Events use a versioned envelope (`TransactionCreated` v1). The consumer processes micro-batches in non-decreasing `occurredAt` order and recomputes velocity, duplicate, spend-window, z-score, and new-merchant features from persisted analytics rows plus the batch, so results do not depend on queue delivery order within a batch. Duplicate events collapse to one row via `ReplacingMergeTree` dedupe by `transaction_id`, and every analytics read uses `FINAL`. Unknown versions and invalid payloads are dropped; loss is accepted per the ingestion spec.

Alternatives: relying on queue FIFO ordering (pg-boss does not guarantee global order, and a poison message would block); storing raw events and recomputing everything at read time (moves cost into every simulation and abandons the precomputed feature-row contract); computing features in the ledger (couples ledger to policy features and duplicates the dataset logic).

### Seed, reset, and readiness

The seed stays deterministic in the ledger: same `mulberry32`, constants, and fingerprint, but it writes transactions and publishes events through the ingest path. `init` runs both Prisma migration chains, bootstraps the ClickHouse table, then invokes the ledger's seed loader. Reset is orchestrated in this order: simopt pauses its consumer, purges queue state, truncates the ClickHouse table, and clears control-store drafts; the ledger truncates, reseeds, and republishes; simopt resumes. `POST /admin/drain` processes everything currently queued and returns counts, giving `scripts/e2e.ts` a deterministic seam instead of polling. These admin operations are internal service endpoints, not product UI features.

Alternatives: seeding the ClickHouse analytics store directly (would bypass the pipeline and invalidate the parity test); a single cross-service reset endpoint in the ledger (creates a runtime dependency of ledger on simopt); e2e polling on lag (racy and contradicts the no-polling stance).

### Web is UI-only, same-origin via rewrites

The browser keeps calling `/api/*`; `next.config.ts` rewrites those paths to simopt and `/ledger/*` to the ledger, so client components do not change and no CORS layer is needed. Server components fetch the services with `cache: "no-store"` instead of importing Prisma. The `/data` page adds ledger totals, processed events, and lag.

Alternatives: converting every page to a client component (more churn, worse loading behavior); keeping a Next BFF with service business logic (reintroduces the in-process coupling the split removes); exposing services directly and adding CORS (extra configuration and inconsistent URLs).

### Language timing

Extract in TypeScript now. A Python (or Java) port of simopt is a separate change: the service boundary, event envelope, OpenSpec specs, unit golden tests, e2e script, and fingerprint parity remain its acceptance suite. Porting simopt later requires swapping the queue to `pgmq`; the ledger may stay TypeScript.

Alternatives: writing simopt in Python immediately (combines topology risk with language risk in one change); Java now (more boilerplate for the same behavioral result).

## Risks / Trade-offs

- **Feature parity with the batch pipeline** is the main correctness risk, including mapping every field to the ClickHouse table and deduplicating with `FINAL`. Mitigation: build the parity test first (seed → drain → compare every feature row and metric to the reference), and gate UI work on it.
- **ClickHouse dedupe is asynchronous**: `ReplacingMergeTree` merges out duplicates in the background. Mitigation: every read uses `FINAL`, and the parity test queries with `FINAL`; the drain returns only after the batch insert completes.
- **Consumer ordering**: events may arrive out of order relative to `occurredAt`. Mitigation: ordered micro-batches plus recomputation from persisted rows; document the watermark as the state identifier.
- **Reset races**: events published during a reset could repopulate analytics. Mitigation: pause the consumer, purge the queue, truncate ClickHouse and control drafts, then reseed and resume in the fixed order; assert zero lag after drain in e2e.
- **Store count and init ordering**: two Prisma migration chains plus a ClickHouse DDL bootstrap; a failure leaves one store ahead. Mitigation: init applies ledger migrations, control migrations, and the ClickHouse bootstrap before seeding; healthchecks gate service start; compose scenarios cover clean start and restart.
- **Operational surface** grows from two containers to eight services (three Postgres instances, ClickHouse, init, ledger, simopt, web). This is the accepted trade recorded in the proposal; the demo story becomes the pipeline plus the policy lab.
- **UI churn**: six server components must stop importing Prisma. Mitigation: shared fetch helpers per service, keep the same response shapes, and change pages in one pass after the services are green.
- **Determinism claim** now depends on analytics state. Mitigation: watermark and lag in every dataset block; e2e drains before asserting; specs qualify determinism accordingly.

## Migration Plan

1. Contract first: land this OpenSpec change and the `AGENTS.md`/`decisions`/`config.yaml` updates so agents stop generating single-app assumptions.
2. Scaffold workspaces and move pure packages; keep the existing app building and tests green.
3. Build the ledger (schema, intake, publisher, seed, health/reset).
4. Build simopt (control schema, ClickHouse bootstrap, consumer, parity test, then port the API handlers from the existing routes).
5. Rewire web (rewrites, fetch helpers, pipeline panel, orchestrated reset) and remove Prisma from the web app.
6. Replace compose/Dockerfile with the three databases and ClickHouse, update `scripts/e2e.ts`, run the full golden path.
7. Archive the change after specs and code agree.

Rollback: the extraction proceeds in separate commits per phase; until phase 5 the single-app UI is untouched. Reverting the merge restores the single-app topology and the single database; the new services and their schemas are additive until compose is switched.
