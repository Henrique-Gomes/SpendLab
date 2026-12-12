# Docs

`openspec/` is the source of truth for behavior. This directory holds context that is useful for demos, decisions, and future evolution, but it is not a behavior contract.

## Hierarchy

1. `openspec/specs/` — how the system behaves today. Authoritative.
2. `openspec/changes/` — planned changes and their delta specs. While a change is in flight, its delta specs are the target; `openspec/specs/` stays the current behavior until the change is archived.
3. `docs/demo.md` — the current click-by-click demo.
4. `docs/labels.md` — outcome labels, the risk-engine score, and their assumptions.
5. `docs/decisions.md` — current decisions and rejected alternatives.
6. `docs/backlog.md` — deferred work and revisit triggers.
7. `docs/research/` — historical research, comparisons, and scale notes. Not authoritative.

`AGENTS.md` contains the operating rules for changing the code.

## Target topology

`split-ledger-and-simopt` moves the system from one package to three deployables over four Postgres
stores. Its delta specs and design are authoritative; this table is orientation only.

| Deployable | Role | Stores / ports |
| --- | --- | --- |
| `apps/web` | Next.js UI only; no Prisma. Rewrites `/api/*` to simopt and `/ledger/*` to the ledger. | web on host `3000` |
| `apps/ledger` | Fastify intake, deterministic seed, `TransactionCreated` v1 publisher, health, reset. | `db-ledger` on host `5433` |
| `apps/simopt` | Fastify ingestion consumer plus the synchronous policy, simulation, evaluation, and optimization API; drain and reset. | `db-control` `5435`, `db-analytics` `5436`; queue `db-queue` `5434` |
| `init` | One-shot: three Prisma migration chains, then seeds through the ledger. `web` never migrates. | — |

Ingestion is fire-and-forget: one event per committed transaction, no outbox, relay, automatic retry,
dead-letter queue, or backoff; loss is accepted and visible as lag, and the consumer upserts by
`transactionId`. Simulation and optimization stay synchronous with no run record, progress, or cancel.
The analytics store is Postgres in this change; ClickHouse is the separate follow-up
`adopt-clickhouse-analytics`.

Status: the split is implemented through phase 6 and task 7.1 — the workspaces, the three
deployables, the four stores, the multi-target Dockerfile, the eight-service Compose stack, and the
golden path in `scripts/e2e.ts`. Tasks 7.2–7.4 (seed parity and demo numbers, determinism and loss,
final validation) remain before the change is archived, so
`openspec/changes/split-ledger-and-simopt/` is still the authority for this topology.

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
| `npm run db:generate` / `npm run db:migrate` | the ledger, control, and analytics Prisma chains, in that order |
| `npm run db:seed:ledger` | deterministic 30,010-row seed through the ledger ingest path (`db:seed` is an alias) |
| `npm run db:seed:simopt` | baseline policy, after the ledger seed and a drain |
| `docker compose up --build` | four stores, one-shot `init`, ledger, simopt, web |

Per-store commands are `db:generate:{ledger,control,analytics}` and
`db:migrate:{ledger,control,analytics}`. Init order is fixed: migrate the three chains, seed the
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
| `demo.md` | Three-minute demo script using the current seed and optimizer result |
| `labels.md` | Outcome-event labels, the 90-day window, the risk-engine score, and assumptions |
| `decisions.md` | Current decisions, rejected alternatives, and upgrade paths |
| `backlog.md` | Deferred options, follow-ups, and revisit triggers |
| `research/` | Historical research; async-era assumptions are labeled |

## Historical research

The files in `research/` predate the stateless implementation. They are retained for rationale and scale thinking. Each file starts with a banner naming `openspec/specs/` as authoritative. Do not use them as a specification for current behavior. The service-boundary target now lives in the `split-ledger-and-simopt` change and its `adopt-clickhouse-analytics` follow-up, not in the research notes.
