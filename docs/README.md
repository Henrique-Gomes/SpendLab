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

Status: phase 1 of the split updates only the contract and these docs. The workspace, services,
schemas, and eight-service compose are pending; the commands in `README.md` remain the current
single-package commands, and the command check is pending the workspace phase.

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
