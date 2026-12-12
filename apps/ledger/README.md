# Ledger service

Fastify service that owns `db-ledger`: transaction intake, the deterministic seed
loader, the `TransactionCreated` v1 publisher, health, and reset.

> **Status: phase 3.1 schema.** `GET /health` and the ledger Prisma schema
> (`prisma/ledger/schema.prisma`) with its initial migration exist. Transaction
> intake, the seed loader, the publisher, the queue probe, and `POST /admin/reset`
> land in the rest of task group 3.

## Ledger schema

`prisma/ledger/schema.prisma` owns `db-ledger` and nothing else:

| Model | Contents |
| --- | --- |
| `Department` | Department master data |
| `Employee` | Employee master data and its department |
| `Merchant` | Merchant master data, category, country, approved flag |
| `Transaction` | Intake row: identity, employee/merchant, amount and currency, occurrence time, description, story flag, outcome-label and risk-engine score fields |
| `LedgerMeta` | Deterministic seed metadata: seed, feature version, fingerprint, row count, last transaction time |

Policy, policy-version, decision, approval, feature-row, and analytics tables are
not part of this chain; they live in the other stores. Derived feature columns
(spend aggregates, velocity, duplicate counts, z-score, new-merchant and
country-mismatch flags) are computed by simopt and are never stored in the ledger.

The schema generates its own Prisma client into `apps/ledger/generated/prisma`
(gitignored) instead of the root `node_modules/@prisma/client`. `src/` code
imports it through the `#prisma` subpath declared in `package.json`, so the same
specifier resolves from `src/` (tsx) and `dist/` (node).

## Environment

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `LEDGER_DATABASE_URL` | yes for a healthy service | — | `db-ledger` connection string (Compose: `db-ledger` on host port `5433`) |
| `PORT` | no | `4010` | HTTP port |
| `HOST` | no | `127.0.0.1` | Bind interface. Compose sets `0.0.0.0`; nothing publishes ports yet |

Store URLs are service-specific so one process never guesses which store a
shared `DATABASE_URL` meant. The queue gets its own `QUEUE_DATABASE_URL` on the
service that talks to it.

## Scripts

From the repository root:

```bash
npm run dev:ledger         # tsx watch src/server.ts
npm run build:ledger       # tsc -> apps/ledger/dist
npm run start:ledger       # node dist/server.js
npm run db:generate:ledger # generate the ledger Prisma client
npm run db:migrate:ledger  # prisma migrate deploy against LEDGER_DATABASE_URL
```

Or from `apps/ledger`: `npm run dev`, `npm run build`, `npm run typecheck`,
`npm run start`, `npm run db:generate`, `npm run db:migrate`, and
`npm run db:migrate:dev` (creates a new migration). Every ledger Prisma command
resolves `LEDGER_DATABASE_URL` — Prisma validates the datasource env var even for
`generate`, so export it first. The root `db:generate` and `db:migrate` still
operate on the single-app root schema.

## `GET /health`

Probes `db-ledger` with `SELECT 1`. Connectivity only in this phase: seed totals
and the queue probe are added by task 3.4.

`200` when the probe succeeds:

```json
{
  "ok": true,
  "service": "ledger",
  "version": "0.1.0",
  "stores": [{ "name": "ledger", "envVar": "LEDGER_DATABASE_URL", "ok": true, "latencyMs": 3 }]
}
```

`503` when `LEDGER_DATABASE_URL` is unset or the store is unreachable:

```json
{
  "ok": false,
  "service": "ledger",
  "version": "0.1.0",
  "error": "ledger store unavailable: LEDGER_DATABASE_URL is not set",
  "stores": [{ "name": "ledger", "envVar": "LEDGER_DATABASE_URL", "ok": false, "latencyMs": 0, "error": "LEDGER_DATABASE_URL is not set" }]
}
```

A missing store URL does not stop the process: the service boots, health reports
that store as down, and it flips to `200` once the database is reachable.
