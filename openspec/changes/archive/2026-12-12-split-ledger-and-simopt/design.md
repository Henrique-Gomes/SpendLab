# Design

## Context

See `proposal.md` — Why. The shipped code is a single Next.js app whose route handlers and six server components read one Postgres database through Prisma. The pure domain (`src/lib/domain`, `src/lib/optimizer`) has no framework dependencies; `src/lib/seed.ts` generates the 30,010-row dataset and computes feature rows in one batch pass; `scripts/e2e.ts` exercises the HTTP golden path.

Constraints: the deterministic seed fingerprint and documented demo numbers are part of the contract; simulation and optimization remain synchronous; OpenSpec is authoritative, so `AGENTS.md`, `docs/decisions.md`, and `openspec/config.yaml` are updated in the same change; the local machine's npm config needs `--include=dev`.

## Goals / Non-Goals

**Goals:**

- Introduce the ledger and simulator/optimizer as separate services with a fire-and-forget event pipeline, while preserving the existing HTTP contracts for simulation, optimization, evaluation, and policy management.
- Keep the pure domain and optimizer code unchanged by moving them into shared workspace packages.
- Make analytics derivation reproducible: the canonical seeded event stream must produce the reference feature rows exactly.
- Make pipeline state observable (watermark, lag) and give the golden path a deterministic readiness seam.

**Non-Goals:**

- No run records, progress, cancellation, retries, outbox, DLQ, or automatic backoff.
- No cross-store transactions: the ledger, queue, control, and analytics stores are independent, and ingestion loss is accepted.
- No ClickHouse or columnar store in this change; the analytics store is Postgres here. The engine swap is the separate `adopt-clickhouse-analytics` change.
- No language migration in this change; the services are TypeScript so the extraction is reviewable independently of a later port.
- No changes to the activation lifecycle, auth, or approval inbox; no change to evaluation semantics, policy schema, or optimizer algorithm.

## Decisions

### Three deployables: web, ledger, simopt

`apps/web` keeps the Next.js UI and loses all Prisma/domain imports. `apps/ledger` owns transaction intake and event publication. `apps/simopt` owns the control database, the Postgres analytics database, the ingestion consumer, policies, and the synchronous API. The services are Fastify apps: small, conventional, and well represented in model training data, without introducing a second metaframework. npm workspaces hold `packages/domain` and `packages/optimizer` verbatim so unit tests move without modification.

Alternatives: keeping API routes in Next and calling a Python/Java optimizer service (does not extract the ledger); a single service with two entrypoints (queue consumer + API) that still owns all stores (does not separate ownership); adopting a monorepo tool beyond npm workspaces (extra configuration for one package graph).

### Queue has its own Postgres instance

The `TransactionCreated` queue is a `pgboss` schema in a dedicated `db-queue` Postgres instance. The ledger enqueues after commit; simopt's worker connects to `db-queue` only for queue operations, to `db-control` for policy data, and to `db-analytics` for feature rows. There is no outbox, so cross-store atomicity is not a goal: a committed transaction whose publish failed is simply lost to analytics. The old co-location rationale (atomic `Run` + job creation, worker status reads from the primary) does not apply because there is no run record, no progress, and no status in the ledger.

Alternatives: pg-boss inside `db-ledger` (rejected: shares a store with no atomicity benefit); `pgmq` (kept as the language-neutral swap if the services stop being TypeScript); RabbitMQ (rejected for this change: another runtime and protocol for a single-producer, seed-burst pipeline whose retries and dead-lettering must be disabled anyway).

### Postgres analytics and control stores

Feature rows live in `db-analytics`, a Postgres database with one `PolicyFeatureRow` per `transactionId`; the consumer upserts by that key, so duplicate deliveries leave one row. Policy and policy-version CRUD lives in `db-control`, a separate transactional Postgres. Simopt owns both stores; the ledger owns neither. Postgres keeps this change focused on service extraction; a separate change can swap the feature store to a columnar engine without changing the service boundary.

Alternatives: ClickHouse now (moved to `adopt-clickhouse-analytics`); one Postgres for policies and features (simpler, but couples the control plane to the analytics write path and makes the later engine swap replace a shared store); DuckDB embedded (single-writer file, Node binding maturity, and it would still need a policy Postgres).

### Event contract and ordering

Events use a versioned envelope (`TransactionCreated` v1). The consumer processes micro-batches in non-decreasing `occurredAt` order and recomputes velocity, duplicate, spend-window, z-score, and new-merchant features from persisted analytics rows plus the batch, so results do not depend on queue delivery order within a batch. Duplicate events upsert by `transaction_id`; unknown versions and invalid payloads are dropped. Loss is accepted per the ingestion spec.

Alternatives: relying on queue FIFO ordering (pg-boss does not guarantee global order, and a poison message would block); storing raw events and recomputing everything at read time (moves cost into every simulation and abandons the precomputed feature-row contract); computing features in the ledger (couples ledger to policy features and duplicates the dataset logic).

### Seed, reset, and readiness

The seed stays deterministic in the ledger: same `mulberry32`, constants, and fingerprint, but it writes transactions and publishes events through the ingest path. `init` runs the three Prisma migration chains, then invokes the ledger's seed loader. Reset is orchestrated in this order: simopt pauses its consumer, purges queue state, truncates the analytics tables, and clears control-store drafts; the ledger truncates, reseeds, and republishes; simopt resumes. `POST /admin/drain` processes everything currently queued and returns counts, giving `scripts/e2e.ts` a deterministic seam instead of polling. These admin operations are internal service endpoints, not product UI features.

Alternatives: seeding the analytics store directly (would bypass the pipeline and invalidate the parity test); a single cross-service reset endpoint in the ledger (creates a runtime dependency of ledger on simopt); e2e polling on lag (racy and contradicts the no-polling stance).

### Web is UI-only, same-origin via rewrites

The browser keeps calling `/api/*`; `next.config.ts` rewrites those paths to simopt and `/ledger/*` to the ledger, so client components do not change and no CORS layer is needed. Server components fetch the services with `cache: "no-store"` instead of importing Prisma. The `/data` page adds ledger totals, processed events, and lag.

Alternatives: converting every page to a client component (more churn, worse loading behavior); keeping a Next BFF with service business logic (reintroduces the in-process coupling the split removes); exposing services directly and adding CORS (extra configuration and inconsistent URLs).

### Language timing

Extract in TypeScript now. A Python (or Java) port of simopt is a separate change: the service boundary, event envelope, OpenSpec specs, unit golden tests, e2e script, and fingerprint parity remain its acceptance suite. Porting simopt later requires swapping the queue to `pgmq`; the ledger may stay TypeScript.

Alternatives: writing simopt in Python immediately (combines topology risk with language risk in one change); Java now (more boilerplate for the same behavioral result).

### ClickHouse is a follow-up, not part of the extraction

The analytics store is Postgres in this change. `adopt-clickhouse-analytics` swaps only the feature store to ClickHouse after the simopt boundary exists; the ledger, queue, and control stores remain unchanged. This keeps topology risk and storage-engine risk in separate changes, each with its own parity gate.

Alternatives: doing both in one change (larger review surface, two independent failure modes); never adding a columnar store (the target architecture asks for one, but it is a separate decision).

## Risks / Trade-offs

- **Feature parity with the batch pipeline** is the main correctness risk, including mapping every field to the Postgres feature row. Mitigation: build the parity test first (seed → drain → compare every feature row and metric to the reference), and gate UI work on it.
- **Consumer ordering**: events may arrive out of order relative to `occurredAt`. Mitigation: ordered micro-batches plus recomputation from persisted rows; document the watermark as the state identifier.
- **Reset races**: events published during a reset could repopulate analytics. Mitigation: pause the consumer, purge the queue, truncate the analytics tables and control drafts, then reseed and resume in the fixed order; assert zero lag after drain in e2e.
- **Store count and init ordering**: three Prisma migration chains; a failure leaves one store ahead. Mitigation: init applies ledger, control, and analytics migrations before seeding; healthchecks gate service start; compose scenarios cover clean start and restart.
- **Operational surface** grows from two containers to eight services (four Postgres instances, init, ledger, simopt, web). This is the accepted trade recorded in the proposal; the demo story becomes the pipeline plus the policy lab.
- **UI churn**: six server components must stop importing Prisma. Mitigation: shared fetch helpers per service, keep the same response shapes, and change pages in one pass after the services are green.
- **Determinism claim** now depends on analytics state. Mitigation: watermark and lag in every dataset block; e2e drains before asserting; specs qualify determinism accordingly.

## Migration Plan

1. Contract first: land this OpenSpec change and the `AGENTS.md`/`decisions`/`config.yaml` updates so agents stop generating single-app assumptions.
2. Scaffold workspaces and move pure packages; keep the existing app building and tests green.
3. Build the ledger (schema, intake, publisher, seed, health/reset).
4. Build simopt (analytics and control schemas, consumer, parity test, then port the API handlers from the existing routes).
5. Rewire web (rewrites, fetch helpers, pipeline panel, orchestrated reset) and remove Prisma from the web app.
6. Replace compose/Dockerfile with the four databases, update `scripts/e2e.ts`, run the full golden path.
7. Archive the change after specs and code agree.

Rollback: the extraction proceeds in separate commits per phase; until phase 5 the single-app UI is untouched. Reverting the merge restores the single-app topology and the single database; the new services and their schemas are additive until compose is switched. The ClickHouse change is independent and can be reverted separately by restoring the Postgres feature store and re-draining the event stream.
