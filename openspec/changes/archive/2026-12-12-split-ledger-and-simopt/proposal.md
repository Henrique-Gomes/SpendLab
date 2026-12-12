# Proposal

## Why

The project's target system is two backend services — a ledger that owns transaction intake and a simulator/optimizer that owns a derived analytics store — with fire-and-forget events between them and no consistency guarantees beyond eventual visibility. That target was recorded as v2 in `docs/research/evolution.md` and then lost: `AGENTS.md` and the `platform-operations` spec now ban any queue, worker, or service split, while `docs/backlog.md` still defers the split. The contradiction blocks the intended architecture and forces every backend change into the Next.js process.

## What Changes

- Split into three deployables: **web** (Next.js UI only, no Prisma), **ledger** (transaction intake and event publication), and **simopt** (ingestion consumer plus the synchronous policy, simulation, evaluation, and optimization API).
- **BREAKING** Four Postgres databases replace the single database: `db-ledger` (transactions and master data), `db-queue` (a dedicated Postgres instance holding only the `pgboss` schema), `db-control` (policy and policy-version CRUD), and `db-analytics` (the derived feature rows). The analytics store stays Postgres in this change so the extraction is reviewable independently of a storage engine swap.
- **BREAKING** Ingestion is event-driven: `POST /transactions` persists, commits, then publishes one `TransactionCreated v1` event fire-and-forget. No outbox, relay, retries, DLQ, or backoff. Loss is accepted; the consumer is idempotent by `transactionId` and reports a watermark and lag.
- **BREAKING** Docker Compose grows to `db-ledger`, `db-queue`, `db-control`, `db-analytics`, `init`, `ledger`, `simopt`, and `web`, with three Prisma migration chains; `init` seeds through the ledger; web never migrates.
- **BREAKING** The seed becomes a deterministic event producer; the ledger-side fingerprint stays `63ada325…d7fb`; analytics must reach exact parity with today's feature rows once the pipeline is caught up.
- **BREAKING** Reset becomes a two-service orchestration (purge the queue, truncate the analytics tables and control-store drafts, truncate and reseed the ledger, drain).
- Unchanged: simulation and optimization stay synchronous with no run id, progress, or cancel; the existing activation lifecycle remains; the fixed-form editor; label isolation; a config schema; the documented demo numbers; and pure deterministic domain logic.
- Replace the over-broad "never specify workers or queues" rule in `openspec/config.yaml` with ingestion-specific constraints; update `AGENTS.md`, `docs/decisions.md`, `docs/backlog.md`, and the README map.
- ClickHouse is deliberately a separate follow-up change (`adopt-clickhouse-analytics`): it replaces only the `db-analytics` feature store after the service boundary exists. This change is its prerequisite.

## Capabilities

### New Capabilities

- `ledger-ingestion`: transaction intake and deterministic seed loading, commit-then-publish fire-and-forget events, accepted loss, idempotent ordered consumption, ingest watermark and lag, and the reset orchestration boundary between the two services.

### Modified Capabilities

- `platform-operations`: deployment becomes web + ledger + simopt + four Postgres stores; compose, init ordering, per-service health, commands, golden path with deterministic drain, and determinism scoped to the analytics state.
- `spend-dataset`: the seed flows through the ledger as an event stream; feature rows are a derived, lagging Postgres copy; fingerprint stays ledger-side with a caught-up parity requirement; reset is orchestrated across services.
- `policy-simulation`: rows are read from the analytics store; dataset metadata gains ingest watermark and lag; determinism is qualified by the analytics state.
- `policy-optimization`: same analytics-store read and watermark qualification; search contract unchanged.
- `dashboard`: the data screen reports pipeline status — ledger totals versus analytics counts and lag.

## Impact

- **New apps**: `apps/ledger`, `apps/simopt` (Fastify); `apps/web` hosts the existing Next.js UI. `packages/domain` and `packages/optimizer` receive the pure code verbatim. npm workspaces with the machine's `--include=dev` quirk.
- **Prisma**: three schemas and migration chains (`prisma/ledger`, `prisma/control`, `prisma/analytics`); the `pgboss` schema is managed by the queue library in `db-queue`.
- **APIs**: existing paths and payloads unchanged (served by simopt, proxied by Next rewrites); new `POST /transactions` and `GET /health` on ledger; per-service `POST /admin/reset`; simopt `POST /admin/drain` test seam; `GET /api/data/summary` and simulation/optimization dataset blocks gain watermark and lag.
- **Infra**: multi-target Dockerfile (`web`, `ledger`, `simopt`, `init`); compose with four Postgres databases, healthchecks, and dependency ordering; new environment variables for the four database URLs.
- **Tests**: domain unit tests move unchanged; new consumer parity integration test (30,010 rows in the Postgres analytics store, fingerprint, documented rates to the existing golden values); `scripts/e2e.ts` gains orchestrated reset and deterministic drain.
- **Contract docs**: `AGENTS.md` hard rules, `docs/decisions.md` rows, `docs/backlog.md`, `README.md`, `docs/README.md`, and `openspec/config.yaml` context and rules.
- **Follow-up**: `adopt-clickhouse-analytics` replaces the `db-analytics` feature store with ClickHouse; it assumes this change is applied and does not touch the ledger, queue, or control stores.
