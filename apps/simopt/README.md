# Simulator/optimizer service

Fastify service that owns `db-control` and `db-analytics` and connects to
`db-queue` for queue operations only: ingestion consumer, ingest watermark and
lag, policy and policy-version API, synchronous simulation, evaluation,
optimization, health, drain, and reset.

> **Status: phase 4.1 analytics schema.** Only `GET /health` exists as a route.
> `prisma/analytics/schema.prisma` and its initial migration define the
> `db-analytics` store and its dedicated Prisma client, and
> `npm run db:generate:analytics` / `npm run db:migrate:analytics` operate it.
> The pg-boss consumer, feature pipeline, watermark/lag reporting, policy API,
> simulation, evaluation, optimization, `POST /admin/drain`, and
> `POST /admin/reset` still land later in task group 4 of
> `split-ledger-and-simopt`; the control schema is task 4.2.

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
npm run build:simopt           # generate the analytics client, tsc -> apps/simopt/dist
npm run start:simopt           # node dist/server.js
npm run db:generate:analytics  # generate the analytics Prisma client
npm run db:migrate:analytics   # prisma migrate deploy against ANALYTICS_DATABASE_URL
```

Or from `apps/simopt`: `npm run dev`, `npm run build`, `npm run typecheck`,
`npm run start`, `npm run db:generate:analytics`, `npm run db:migrate:analytics`,
and `npm run db:migrate:analytics:dev` (creates a new migration). `build` and
`typecheck` generate the analytics client first, so a fresh checkout needs no
manual step.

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
