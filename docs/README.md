# Docs

`openspec/` is the source of truth for behavior. This directory holds context that is useful for demos, decisions, and future evolution, but it is not a behavior contract.

## Hierarchy

1. `openspec/specs/` — how the system behaves today. Authoritative.
2. `openspec/changes/` — planned changes and their delta specs. While a change is in flight, its delta specs are the target; `openspec/specs/` stays the current behavior until the change is archived.
3. [`docs/architecture.md`](architecture.md) — the current topology, deployment, components, flows, data model, and API inventory as Mermaid diagrams. Explanatory orientation, not a contract.
4. `docs/demo.md` — the current click-by-click demo.
5. `docs/labels.md` — outcome labels, the risk-engine score, and their assumptions.
6. `docs/decisions.md` — current decisions and rejected alternatives.
7. `docs/backlog.md` — deferred work and revisit triggers.
8. `docs/research/` — historical research, comparisons, and scale notes. Not authoritative.

`AGENTS.md` contains the operating rules for changing the code.

## Current topology

`split-ledger-and-simopt` (archived) moved the system from one package to three deployables,
`adopt-clickhouse-analytics` (archived) replaced the analytics Postgres store with ClickHouse, and
`transaction-outcomes` (implemented, not archived) made outcomes an append-only source with a
ClickHouse replica and read-time labels. The result is three deployables over three Postgres stores
plus ClickHouse. The current `openspec/specs/` are the baseline, and this table is orientation only.

| Deployable | Role | Stores / ports |
| --- | --- | --- |
| `apps/web` | Next.js UI only; no Prisma. Rewrites `/api/*` to simopt and `/ledger/*` to the ledger. | web on host `3000` |
| `apps/ledger` | Fastify intake, append-only outcome feedback (`POST /transactions/:id/outcomes`), deterministic seed (transactions and outcomes), `TransactionCreated` and `OutcomeObserved` v1 publisher, health, reset. | `db-ledger` on host `5433` |
| `apps/simopt` | Fastify ingestion consumer for both event streams plus the synchronous policy, simulation, evaluation, and optimization API over derived labels; drain and reset. | `db-control` `5435`, ClickHouse `8123` (analytics store); queue `db-queue` `5434` |
| `init` | One-shot: the ledger and control Prisma chains, the ClickHouse bootstrap, then seeds through the ledger. `web` never migrates. | — |

Ingestion is fire-and-forget: one event per committed transaction and one per outcome observation, no
outbox, relay, automatic retry, dead-letter queue, or backoff; loss is accepted and visible as lag in
its lane. The consumer inserts by `transactionId` and by outcome id into ClickHouse, where
`ReplacingMergeTree` + `FINAL` collapse duplicates, and it writes one watermark per lane. Simulation
and optimization stay synchronous with no run record, progress, or cancel. The analytics store is
ClickHouse; the split's `db-analytics` Postgres database, its schema, and its volume are gone, and so
is the rollback path.

Status: the split and ClickHouse changes are archived, and `transaction-outcomes` phases 1–5 are
implemented and verified (source and feedback endpoint, replica, seeded outcomes and derived labels,
read surfaces, demo UI, e2e, docs). The reference feature rows, the outcome replica, and both
watermarks live in ClickHouse; the authoritative outcome observations live in `db-ledger`. There is no
Postgres analytics store.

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

Per-store commands are `db:generate:{ledger,control}` and `db:migrate:{ledger,control}`. Init order
is fixed: migrate the ledger and control chains, bootstrap ClickHouse, seed the ledger, drain
(`POST /admin/drain`), then seed the baseline policy; the one-shot `init` service runs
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
| [`architecture.md`](architecture.md) | Current topology, deployment, components, ingestion and outcome feedback flows, data model, and the API inventory as committed Mermaid diagrams; links the specs, schemas, and route sources |
| `demo.md` | Three-minute demo script using the current seed, outcome feedback, and optimizer result |
| `labels.md` | Outcome observations, the source/replica, the derived label view, the 90-day window, the risk-engine score, and assumptions |
| `decisions.md` | Current decisions, rejected alternatives, and upgrade paths |
| `backlog.md` | Deferred options, follow-ups, and revisit triggers |
| `research/` | Historical research; async-era assumptions are labeled |

## Historical research

The files in `research/` predate the stateless implementation. They are retained for rationale and scale thinking. Each file starts with a banner naming `openspec/specs/` as authoritative. Do not use them as a specification for current behavior. The service boundary and ClickHouse store are current; the archived changes and `docs/architecture.md` describe the delivered topology, not the research notes.
