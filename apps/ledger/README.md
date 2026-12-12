# Ledger service

Fastify service that owns `db-ledger`: transaction intake, the deterministic seed
loader, the `TransactionCreated` v1 publisher, health, and reset.

> **Status: phase 2.3 skeleton.** Only `GET /health` exists. Transaction intake,
> the seed loader, the publisher, the queue probe, and `POST /admin/reset` land in
> task group 3 of `split-ledger-and-simopt`; there is no Prisma schema here yet.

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
npm run dev:ledger      # tsx watch src/server.ts
npm run build:ledger    # tsc -> apps/ledger/dist
npm run start:ledger    # node dist/server.js
```

Or from `apps/ledger`: `npm run dev`, `npm run build`, `npm run typecheck`,
`npm run start`.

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
