# Simulator/optimizer service

Fastify service that owns `db-control` and `db-analytics` and connects to
`db-queue` for queue operations only: ingestion consumer, ingest watermark and
lag, policy and policy-version API, synchronous simulation, evaluation,
optimization, health, drain, and reset.

> **Status: phase 2.3 skeleton.** Only `GET /health` exists. Prisma schemas, the
> pg-boss consumer, watermark/lag, the policy API, simulation, evaluation,
> optimization, `POST /admin/drain`, and `POST /admin/reset` land in task group 4
> of `split-ledger-and-simopt`.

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
npm run dev:simopt      # tsx watch src/server.ts
npm run build:simopt    # tsc -> apps/simopt/dist
npm run start:simopt    # node dist/server.js
```

Or from `apps/simopt`: `npm run dev`, `npm run build`, `npm run typecheck`,
`npm run start`.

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
