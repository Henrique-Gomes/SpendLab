# Simulator/optimizer service

Fastify service that owns `db-control` and `db-analytics` and connects to
`db-queue` for queue operations only: ingestion consumer, ingest watermark and
lag, policy and policy-version API, synchronous simulation, evaluation,
optimization, health, drain, and reset.

> **Status: phase 4.2 control schema.** Only `GET /health` exists as a route.
> `prisma/analytics/schema.prisma` and `prisma/control/schema.prisma` (each with
> its initial migration) define the `db-analytics` and `db-control` stores and
> their dedicated Prisma clients, and
> `npm run db:generate:analytics` / `npm run db:migrate:analytics` plus
> `npm run db:generate:control` / `npm run db:migrate:control` operate them.
> The pg-boss consumer, feature pipeline, watermark/lag reporting, policy API,
> simulation, evaluation, optimization, `POST /admin/drain`, and
> `POST /admin/reset` still land later in task group 4 of
> `split-ledger-and-simopt`.

## Environment

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `CONTROL_DATABASE_URL` | yes for a healthy service | — | `db-control` connection string (Compose: host port `5435`) |
| `ANALYTICS_DATABASE_URL` | yes for a healthy service | — | `db-analytics` connection string (Compose: host port `5436`) |
| `QUEUE_DATABASE_URL` | yes for a healthy service | — | `db-queue` connection string (Compose: host port `5434`); transport only |
| `PORT` | no | `4020` | HTTP port |
| `HOST` | no | `127.0.0.1` | Bind interface. Compose sets `0.0.0.0`; nothing publishes ports yet |

Store URLs are service-specific so one process never guesses which store a
shared `DATABASE_URL` meant. Simopt never reads the ledger store: it compares
against ledger totals through the ledger's API, not its database.

## Scripts

From the repository root:

```bash
npm run dev:simopt             # tsx watch src/server.ts
npm run build:simopt           # generate both Prisma clients, tsc -> apps/simopt/dist
npm run start:simopt           # node dist/server.js
npm run db:generate:analytics  # generate the analytics Prisma client
npm run db:migrate:analytics   # prisma migrate deploy against ANALYTICS_DATABASE_URL
npm run db:generate:control    # generate the control Prisma client
npm run db:migrate:control     # prisma migrate deploy against CONTROL_DATABASE_URL
```

Or from `apps/simopt`: `npm run dev`, `npm run build`, `npm run typecheck`,
`npm run start`, `npm run db:generate` (both clients),
`npm run db:generate:analytics`, `npm run db:migrate:analytics`,
`npm run db:migrate:analytics:dev`, `npm run db:generate:control`,
`npm run db:migrate:control`, and `npm run db:migrate:control:dev` (creates a new
migration). `build` and `typecheck` generate both clients first, so a fresh
checkout needs no manual step. `prisma generate` does not need a live database,
but `prisma validate` and every migrate command need the store URL (`prisma`
resolves `env()` while loading the schema).

## Analytics schema

`prisma/analytics/schema.prisma` owns `db-analytics` and nothing else:

| Model | Contents |
| --- | --- |
| `PolicyFeatureRow` | One live row per delivered transaction, keyed by `transactionId`: feature version, occurrence time, amount and currency, employee/department and merchant attributes, time features, spend aggregates, velocity/duplicate counts, z-score, new-merchant/country-mismatch flags, story flag, risk-engine score fields, and the derived outcome label fields |
| `FeatureMeta` | Dataset metadata (single row, id `current`): feature version, fingerprint, seed, row count, last transaction time, label as-of, risk-engine version, calibration |
| `IngestState` | Ingest watermark/counters (single row, id `current`): last processed event time, processed event count, last event id, updated at |

`PolicyFeatureRow` is **self-contained**: it has no foreign key to a ledger table,
because `db-analytics` is a separate store and the consumer builds the whole row
from the `TransactionCreated` v1 payload plus previously persisted rows. Outcome
labels (`riskOutcome`, `riskType`, `outcomeSource`, `labelMaturedAt`) are stored
for metrics and optimizer scoring only and never enter `PolicyContext` or the
evaluator; `riskScore` is report-only.

The schema generates its own Prisma client into `apps/simopt/generated/analytics`
(gitignored) instead of the root `node_modules/@prisma/client` or the ledger
client. Source code imports it through the `#prisma/analytics` subpath declared
in `package.json`, so the same specifier resolves from `src/` (tsx) and `dist/`
(node). The root `db:generate`, `db:migrate`, and `db:*:ledger` scripts still
operate on their own schemas.

## Control schema

`prisma/control/schema.prisma` owns `db-control` and nothing else:

| Model | Contents |
| --- | --- |
| `Policy` | Policy identity: `id`, `name`, optional `description`, the nullable unique `activeVersionId` active pointer with its `activeVersion` relation, the `versions` list, and `createdAt` |
| `PolicyVersion` | Immutable version history: `id`, `policyId`, `version`, `config` (JSON), `configHash`, `status`, optional `metrics` (JSON), optional `note`, `createdAt`, and the `activeFor` reverse side of the active pointer; unique on `policyId` + `version`, indexed on `policyId` + `status` |

The activation lifecycle lives in `PolicyVersion.status` (`draft`, `active`,
`archived`) plus the policy's single `activeVersionId` pointer, which is what
keeps "at most one active version per policy" true: activation sets the pointer,
flips the draft to `active`, and archives the previous active in one
transaction, so the pointer and the one `active` row cannot disagree. New
versions are drafts, archived versions are terminal, and activating the already
active version changes nothing. The columns were carried over from the pre-split
`prisma/schema.prisma` unchanged so the policy handlers ported in task 4.7 keep
the same contract.

The control store holds no transactions, master data, feature rows, dataset
metadata, decisions, approval requests, or outcome events: those belong to
`prisma/ledger`, `prisma/analytics`, a response body, or nothing at all in this
build. Outcome labels travel in the `TransactionCreated` v1 payload and are
persisted on the analytics feature row for metrics.

Like the analytics schema, the control schema generates its own client into
`apps/simopt/generated/control` (gitignored) and is imported through the
`#prisma/control` subpath, so control, analytics, the ledger client, and the root
client stay separate clients of separate stores.

## `GET /health`

Probes each store with `SELECT 1`: control and analytics database connectivity
plus the queue connection. Skeleton-level only: dataset metadata, the ingest
watermark, and lag are added by task 4.5.

`200` when every probe succeeds:

```json
{
  "ok": true,
  "service": "simopt",
  "version": "0.1.0",
  "stores": [
    { "name": "control", "envVar": "CONTROL_DATABASE_URL", "ok": true, "latencyMs": 2 },
    { "name": "analytics", "envVar": "ANALYTICS_DATABASE_URL", "ok": true, "latencyMs": 2 },
    { "name": "queue", "envVar": "QUEUE_DATABASE_URL", "ok": true, "latencyMs": 1 }
  ]
}
```

`503` when any store URL is unset or any store is unreachable, with the failing
stores named in `error`:

```json
{
  "ok": false,
  "service": "simopt",
  "version": "0.1.0",
  "error": "control store unavailable: CONTROL_DATABASE_URL is not set",
  "stores": [
    { "name": "control", "envVar": "CONTROL_DATABASE_URL", "ok": false, "latencyMs": 0, "error": "CONTROL_DATABASE_URL is not set" }
  ]
}
```

A missing store URL does not stop the process: the service boots, health reports
that store as down, and it flips to `200` once all three stores are reachable.
