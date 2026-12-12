# Docs

`openspec/` is the source of truth for behavior. This directory holds context that is useful for demos, decisions, and future evolution, but it is not a behavior contract.

## Hierarchy

1. `openspec/specs/` — how the system behaves today. Authoritative.
2. `openspec/changes/` — planned changes and their delta specs. While a change is in flight, its delta specs are the target; `openspec/specs/` stays the current behavior until the change is archived.
3. [`docs/architecture.md`](architecture.md) — the current topology, deployment, components, flows, data model, and API inventory as Mermaid diagrams. Explanatory orientation, not a contract.
4. `docs/demo.md` — the current click-by-click demo.
5. `docs/labels.md` — outcome labels, the risk-engine score, and their assumptions.
6. `docs/rollback-clickhouse.md` — how to return the analytics store to Postgres (code revert plus
   re-drain) and the evidence that the reference rows are rebuilt exactly.
7. `docs/decisions.md` — current decisions and rejected alternatives.
8. `docs/backlog.md` — deferred work and revisit triggers.
9. `docs/research/` — historical research, comparisons, and scale notes. Not authoritative.

`AGENTS.md` contains the operating rules for changing the code.

## Target topology

`split-ledger-and-simopt` (archived) moved the system from one package to three deployables, and
`adopt-clickhouse-analytics` (in flight) replaces the analytics Postgres store with ClickHouse. The
result is three deployables over three Postgres stores plus ClickHouse. The in-flight change's delta
specs are authoritative while it is open; this table is orientation only.

| Deployable | Role | Stores / ports |
| --- | --- | --- |
| `apps/web` | Next.js UI only; no Prisma. Rewrites `/api/*` to simopt and `/ledger/*` to the ledger. | web on host `3000` |
| `apps/ledger` | Fastify intake, deterministic seed, `TransactionCreated` v1 publisher, health, reset. | `db-ledger` on host `5433` |
| `apps/simopt` | Fastify ingestion consumer plus the synchronous policy, simulation, evaluation, and optimization API; drain and reset. | `db-control` `5435`, ClickHouse `8123` (analytics store); queue `db-queue` `5434` |
| `init` | One-shot: the ledger and control Prisma chains, the ClickHouse bootstrap, then seeds through the ledger. `web` never migrates. | — |

Ingestion is fire-and-forget: one event per committed transaction, no outbox, relay, automatic retry,
dead-letter queue, or backoff; loss is accepted and visible as lag, and the consumer inserts by
`transactionId` into ClickHouse, where `ReplacingMergeTree` + `FINAL` collapse duplicates. Simulation
and optimization stay synchronous with no run record, progress, or cancel. The analytics store is
ClickHouse; the split's `db-analytics` Postgres database was removed from the runtime in phase 3.3,
and `prisma/analytics` remains only for the rollback path (`docs/rollback-clickhouse.md`).

Status: the split is archived. `adopt-clickhouse-analytics` phases 1–3 are implemented — the
ClickHouse store, the batched consumer, the `FINAL` read path, parity, reset, the Compose/init
switch, and the docs — so the runtime is three deployables over three Postgres stores plus
ClickHouse. Tasks 4.1–4.3 are done: the e2e update, the full verification run, and the rollback
verification, which rebuilt the reference feature rows in the split's Postgres adapter
(`docs/rollback-clickhouse.md`). Only archiving remains, so
`openspec/changes/adopt-clickhouse-analytics/` is still the authority for the analytics store.

## Commands

Every command runs from the repository root; root scripts cover all workspaces.

| Command | Purpose |
| --- | --- |
| `npm run dev` / `npm run start` | web UI (host port `3000`) |
| `npm run dev:ledger` / `npm run start:ledger` | ledger service (internal `4010`) |
| `npm run dev:simopt` / `npm run start:simopt` | simulator/optimizer service (internal `4020`) |
| `npm run build` | production build: web + ledger + simopt |
| `npm run lint` / `npm run typecheck` / `npm run test` | every workspace |
| `npm run verify` | lint + tests + production build |
| `npm run e2e` | golden path against the running stack (`BASE_URL`, default `http://localhost:3000`) |
| `npm run db:generate` / `npm run db:migrate` | the Prisma clients, then the ledger and control runtime chains |
| `npm run db:seed:ledger` | deterministic 30,010-row seed through the ledger ingest path (`db:seed` is an alias) |
| `npm run db:seed:simopt` | baseline policy, after the ledger seed and a drain |
| `npm run clickhouse:bootstrap` | create/verify the ClickHouse database, `policy_feature_rows`, and `ingest_state` (idempotent) |
| `docker compose up --build` | three Postgres stores, ClickHouse, one-shot `init`, ledger, simopt, web |

Per-store commands are `db:generate:{ledger,control,analytics}` and
`db:migrate:{ledger,control,analytics}`; the analytics chain is rollback-only and is not part of the
runtime. Init order is fixed: migrate the ledger and control chains, bootstrap ClickHouse, seed the
ledger, drain (`POST /admin/drain`), then seed the baseline policy; the one-shot `init` service runs
exactly that. Reset (`POST /api/data/reset`) reseeds the ledger, drains synchronously, and restores
the seeded baseline policy. Local values live in `.env.example`: development defaults only, as
`KEY=value` lines to export (`set -a; . ./.env.example; set +a`), never real credentials.

## OpenSpec commands

```bash
openspec list --specs       # current capabilities
openspec list               # in-flight changes
openspec validate --all     # validate specs and changes
openspec view               # dashboard
```

## Index

| File | Purpose |
| --- | --- |
| [`architecture.md`](architecture.md) | Current topology, deployment, components, ingestion and behavior flows, data model, and the API inventory as committed Mermaid diagrams; links the specs, schemas, and route sources |
| `demo.md` | Three-minute demo script using the current seed and optimizer result |
| `labels.md` | Outcome-event labels, the 90-day window, the risk-engine score, and assumptions |
| `decisions.md` | Current decisions, rejected alternatives, and upgrade paths |
| `backlog.md` | Deferred options, follow-ups, and revisit triggers |
| `research/` | Historical research; async-era assumptions are labeled |

## Historical research

The files in `research/` predate the stateless implementation. They are retained for rationale and scale thinking. Each file starts with a banner naming `openspec/specs/` as authoritative. Do not use them as a specification for current behavior. The service-boundary target now lives in the `split-ledger-and-simopt` change and its `adopt-clickhouse-analytics` follow-up, not in the research notes.
