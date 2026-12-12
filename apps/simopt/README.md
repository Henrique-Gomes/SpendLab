# Simulator/optimizer service

Fastify service that owns `db-control` and `db-analytics` and connects to
`db-queue` for queue operations only: ingestion consumer, ingest watermark and
lag, policy and policy-version API, synchronous simulation, evaluation,
optimization, health, drain, and reset.

> **Status: phase 7.1 golden path.** `GET /health`, `GET /api/data/summary`,
> `GET /api/policies`, `GET /api/policies/:id`,
> `POST /api/policies/:id/versions`, `POST /api/policies/:id/activate`,
> `GET /api/policies/:id/compare`, `POST /api/simulate`, `GET /api/evaluate`,
> `POST /api/optimize`, `POST /admin/drain`, `POST /admin/reset`, and
> `POST /api/data/reset` are served. `prisma/analytics/schema.prisma` and
> `prisma/control/schema.prisma` (each with its initial migration) define the
> `db-analytics` and `db-control` stores and their dedicated Prisma clients, and
> `npm run db:generate:analytics` / `npm run db:migrate:analytics` plus
> `npm run db:generate:control` / `npm run db:migrate:control` operate them. The
> `TransactionCreated` v1 consumer reads `db-queue` in ordered micro-batches,
> upserts `PolicyFeatureRow`, recomputes every computed feature column from the
> persisted rows, and advances the `IngestState` watermark in one transaction.
> Health and the summary report the `FeatureMeta` dataset metadata, the ingest
> watermark, the feature-row count, the ledger totals, lag, and the active policy
> block. Policies and versions live only in `db-control`; simulation, evaluation,
> and optimization read only `db-analytics`. The deterministic baseline policy is
> written by `npm run db:seed:simopt` after the ledger seed and the drain. Drain
> processes the queue synchronously; reset orchestrates both services, deletes
> every non-baseline policy version, restores `pv_baseline`, and drains back to
> the seeded baseline.
>
> The policy, simulation, evaluation, and optimization glue lives **only** here.
> The pre-split `apps/web/src/lib/policies.ts`, `apps/web/src/lib/sim/`, and
> `app/api/**` handlers are deleted (task 5.4), so no behavior exists only in the
> web app: every screen reads this service, and `GET /api/data/summary` serves
> both the dashboard and the data screen (`labels`, `stories`, pipeline state).

## Environment

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `CONTROL_DATABASE_URL` | yes for a healthy service | — | `db-control` connection string (Compose: host port `5435`) |
| `ANALYTICS_DATABASE_URL` | yes for a healthy service | — | `db-analytics` connection string (Compose: host port `5436`) |
| `QUEUE_DATABASE_URL` | yes for a healthy service | — | `db-queue` connection string (Compose: host port `5434`); transport only |
| `CLICKHOUSE_URL` | no (phase 1) | — | ClickHouse HTTP endpoint (Compose: host port `8123`). Unset ⇒ no ClickHouse probe is registered |
| `CLICKHOUSE_DATABASE` | no | `spendlab` | ClickHouse database the bootstrap creates and the client targets |
| `CLICKHOUSE_USER` | no | client default | ClickHouse user; Compose and `.env.example` use the development user `spendlab` |
| `CLICKHOUSE_PASSWORD` | no | — | ClickHouse password; Compose and `.env.example` use the development password `spendlab` |
| `LEDGER_URL` | no | — | Ledger service base URL (e.g. `http://ledger:4010`); lag is measured against its totals. Unset or unreachable ⇒ ledger unknown, `lag: null` |
| `PORT` | no | `4020` | HTTP port |
| `HOST` | no | `127.0.0.1` | Bind interface. Compose sets `0.0.0.0`; nothing publishes ports yet |

Store URLs are service-specific so one process never guesses which store a
shared `DATABASE_URL` meant. Simopt never reads the ledger store: it compares
against ledger totals through the ledger's `GET /health` over HTTP, not its
database. `LEDGER_URL` is optional on purpose — see *Ingest watermark and lag*.

## Scripts

From the repository root:

```bash
npm run dev:simopt             # tsx watch src/server.ts
npm run build:simopt           # typecheck (generates both Prisma clients) + esbuild bundle to dist/server.js
npm run start:simopt           # node dist/server.js
npm run db:generate:analytics  # generate the analytics Prisma client
npm run db:migrate:analytics   # prisma migrate deploy against ANALYTICS_DATABASE_URL
npm run db:generate:control    # generate the control Prisma client
npm run db:migrate:control     # prisma migrate deploy against CONTROL_DATABASE_URL
npm run db:seed:simopt         # seed pol_corp_spend/pv_baseline from the drained analytics store
npm run clickhouse:bootstrap   # create/verify the ClickHouse database + policy_feature_rows table
```

Or from `apps/simopt`: `npm run dev`, `npm run build`, `npm run typecheck`,
`npm run start`, `npm run db:generate` (both clients),
`npm run db:generate:analytics`, `npm run db:migrate:analytics`,
`npm run db:migrate:analytics:dev`, `npm run db:generate:control`,
`npm run db:migrate:control`, `npm run db:migrate:control:dev` (creates a new
migration), and `npm run db:seed` (the baseline policy seed; its `predb:seed`
generates both clients). `build` and `typecheck` generate both clients first, so a
fresh checkout needs no manual step. `prisma generate` does not need a live
database, but `prisma validate` and every migrate command need the store URL
(`prisma` resolves `env()` while loading the schema).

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

## ClickHouse client and bootstrap (phase 1)

`adopt-clickhouse-analytics` moves the feature store to ClickHouse. Phase 1 adds
the store, client, schema, and bootstrap; **the consumer and every read still use
the `db-analytics` Prisma adapter above** until phase 2.

`src/clickhouse/` is self-contained:

| Module | Contents |
| --- | --- |
| `settings.ts` | `CLICKHOUSE_URL`/`_DATABASE`/`_USER`/`_PASSWORD` resolution; an empty URL means "unconfigured" |
| `ddl.ts` | The single column list, `CREATE DATABASE IF NOT EXISTS`, `CREATE TABLE IF NOT EXISTS spendlab.policy_feature_rows`, and the `system.*` inspection statements the bootstrap verifies with |
| `mapper.ts` | `FeatureRowInput` ↔ snake_case `ClickHouseFeatureRow`; `DateTime64(3, 'UTC')` text is formatted/parsed as UTC (a space-separated value is **not** read as local time), and nullable columns round-trip |
| `client.ts` | Lazily connected `@clickhouse/client` (`@clickhouse/client` is a production dependency, external to the esbuild bundle), a `SELECT 1` probe bounded at 2 s, and the executor seam the bootstrap uses |
| `bootstrap.ts` | `bootstrapClickHouse()` plus the `npm run clickhouse:bootstrap` CLI |

The table is `ReplacingMergeTree` ordered by `(feature_version, transaction_id)`,
with `DateTime64(3, 'UTC')` timestamps, integer cents, low-cardinality label
columns, and the store-managed `created_at`. It is derived and rebuildable: no
snapshot, dataset version, or backup artifact exists.

The bootstrap creates the database and table with `IF NOT EXISTS` and then reads
back the engine, sort key, and column types; a mismatched existing table raises
`ClickHouseSchemaError` listing the drift instead of silently adopting it. Running
it twice is harmless (the second run issues two no-op statements and verifies).
`init` runs it after the Prisma migrations, and an operator runs it directly:

```bash
CLICKHOUSE_URL=http://127.0.0.1:8123 CLICKHOUSE_DATABASE=spendlab \
  CLICKHOUSE_USER=spendlab CLICKHOUSE_PASSWORD=spendlab \
  npm run clickhouse:bootstrap
```

`GET /health` gains a `clickhouse: { name, envVar, ok, latencyMs, error? }` block
when `CLICKHOUSE_URL` is set. It is **advisory in this phase**: a failed probe is
reported but does not change the status code, because no read or write depends on
ClickHouse yet. Phase 2 makes it authoritative.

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

## Ingestion consumer

`src/ingest/` consumes `TransactionCreated` v1 events from the
`transaction-created` queue in `db-queue` and maintains `db-analytics`.

Contract with the ledger:

- one pg-boss job per committed transaction, `data` is the v1 envelope
  (`eventType`, `schemaVersion`, `eventId`, `publishedAt`, `transaction`);
- the queue is created with `retryLimit: 0`, no retry delay and no dead-letter
  queue, so a failed job is terminal. The consumer re-asserts those options when
  it boots first; pg-boss never rewrites an existing queue;
- ingestion is fire-and-forget. There is no outbox, retry, or backoff on either
  side, a dropped event is a permanent gap, and a duplicate delivery must be
  harmless.

What the consumer does with a fetched micro-batch (`DEFAULT_MICRO_BATCH_SIZE`
= 100 jobs, `DEFAULT_POLL_INTERVAL_MS` = 1000 ms between empty polls):

1. **Validate.** `parseTransactionCreatedEvent` narrows the stored `jsonb`.
   An unknown `schemaVersion` is dropped as `UNKNOWN_SCHEMA_VERSION`; a v1
   envelope with a missing or malformed field is dropped as `INVALID_EVENT`
   with the offending field path. Neither throws: the job is completed without a
   write and the rest of the batch continues.
2. **Order.** The batch is sorted by `occurredAt` and then by transaction id —
   the reference pipeline's comparator — before it is applied, because pg-boss
   delivers in queue order, not occurrence order. Ordering is per batch, so a
   late batch is still late.
3. **Apply.** `createPrismaFeatureStore` runs one Postgres transaction per
   micro-batch:
   1. upsert every row by `transactionId` with the payload columns;
   2. recompute the computed columns for the feature version from the rows that
      are now persisted, in the reference order, and rewrite only the rows that
      changed (see *Feature pipeline* below), refreshing `FeatureMeta`;
   3. advance `IngestState` (`id = 'current'`).

   Duplicate deliveries update the same row; a dropped event never advances the
   watermark; `processedEventCount` counts applied events and only ever
   increments, `lastProcessedEventAt` keeps the newest `publishedAt` it has
   processed, and `lastEventId` names the event carrying that time. Because all
   three steps share one transaction, a pipeline failure rolls the payload
   upserts back as well: the batch is failed as a whole (terminal, `retryLimit:
   0`), nothing is half-written, and the watermark stays behind so the lag
   remains visible.

`PolicyFeatureRow` columns are filled from the payload (identity, occurrence
time, amount/currency, employee/department, merchant/category/country/approved
vendor, story flag, label fields, risk-engine fields) plus the computed features
and the simple UTC time features (`hourOfDay`, `dayOfWeek`, `isWeekend`).

## Feature pipeline

`src/ingest/feature-pipeline.ts` owns the columns neither the ledger nor the
event payload can decide: the spend aggregates (`employeeDailySpendCents`,
`employeeMonthlySpendCents`, `departmentMonthlySpendCents`,
`employeeCategoryMonthlySpendCents`), the velocity and duplicate counts
(`employeeTxnCount24h`, `employeeTxnCount7d`, `employeeMerchantTxnCount30d`,
`duplicateCount48h`), `amountZscore`, `isNewMerchant`, and `countryMismatch`.

It is a deterministic **full recompute from the persisted rows** after every
micro-batch, not an incremental update:

- the rows of the feature version are read back inside the batch transaction,
  sorted by `occurredAt` and then `transactionId` (the reference order), and the
  computed columns are recalculated with
  `@spendlab/domain/features` — the same function the ledger seed uses for its
  in-memory reference rows, so the seed and the store cannot drift;
- only the rows whose values moved are written, via one
  `UPDATE … FROM jsonb_to_recordset(…)` statement per 500 rows;
- delivery order therefore stops mattering: a caught-up store equals the
  reference rows field by field, whatever order the queue delivered in;
- the event-provided label and risk-engine fields are never touched. The
  pipeline does not evaluate policy and does not derive labels.

`FeatureMeta` (`id = 'current'`) is refreshed from the same pass: feature
version, the deterministic dataset fingerprint recomputed over the stored rows,
seed (`1337`), distinct `rowCount`, `lastTransactionAt`, `labelAsOf`, and the
risk-engine version. `calibration` stays `null`: it needs the policy
configuration, which belongs to the control plane, not the feature pipeline.

Cost: one read of the feature version per micro-batch (`O(N)` rows, 23 narrow
columns) plus one reference-algorithm pass over them (`O(N × H)`, `H` the
per-employee history length — roughly `10^7` comparisons for the 30,010-row
seed, well under a second). With a batch size `B` a full drain costs
`O(N² / B)` row computations, so drains should use large batches: the parity
test drains the 30k-event seed in 16 batches of 2,000. The consumer's default
100-row micro-batch is tuned for steady-state arrival, not for loading 30k rows.

Lifecycle (all in `createIngestionConsumer`):

| Member | Behavior |
| --- | --- |
| `start()` | Connects and starts the poll loop. Returns `{ started: true }`, or `{ started: false, reason: "disabled" }` when `QUEUE_DATABASE_URL` or `ANALYTICS_DATABASE_URL` is unset, or `{ started: false, reason: "failed" }` when the queue cannot be reached. Never throws; a failed start is not cached. |
| `stop()` | Stops the loop (cutting an idle wait short), waits for the in-flight batch, and closes the queue client. Idempotent. |
| `pollOnce()` | Fetches and applies exactly one ordered micro-batch and returns `{ received, processed, dropped }`. Takes an optional batch-size override (the drain asks for 2,000); used by tests and by `POST /admin/drain`. |
| `state` | `"running"` while the loop is active, `"stopped"` otherwise. |

The server calls `start()` after `listen` and `stop()` from its Fastify
`onClose` hook, so a missing or unreachable store never stops the process: the
service boots, `/health` reports the store down, and no worker runs.

### Consumer integration suite

`src/ingest/ingest.integration.test.ts` needs a disposable `db-analytics` (with
the analytics migration applied) and an empty `db-queue`, and is skipped
otherwise:

```bash
ANALYTICS_DATABASE_URL=$ANALYTICS_TEST_DATABASE_URL npm run db:migrate:analytics
ANALYTICS_TEST_DATABASE_URL=postgresql://... QUEUE_TEST_DATABASE_URL=postgresql://... \
  npx vitest run apps/simopt/src/ingest
```

The cases cover duplicate delivery (one row), out-of-order delivery within a
batch (processed in occurrence order), unknown schema version, invalid payloads,
watermark monotonicity, the full row mapping, a pipeline failure rolling the
whole batch back, and the batch size. Each case truncates both stores, so neither
URL may point at the sandbox databases.

### Parity suite

`src/ingest/parity.integration.test.ts` is the acceptance test for the feature
pipeline. It runs the ledger seed against a disposable `db-ledger` and
`db-queue`, drains the real consumer into a disposable `db-analytics`, and
compares **every column of every feature row** with the reference dataset the
ledger seed generates in memory (38 columns; only the storage-only `createdAt`
is ignored). It also checks the 30,010 distinct rows, the dataset metadata
(`FeatureMeta`: fingerprint `63ada325…d7fb`, seed, row count, label as-of,
risk-engine version), the ingest watermark, the documented demo metrics
(57.9% review, 11.8% bad approvals, 6.1% deny, $212,072 review cost), and — for
task 4.5 — that the pipeline-state reader sees the same caught-up store with
**zero lag** against the ledger's transaction count. It is skipped unless all
three URLs are set:

```bash
LEDGER_DATABASE_URL=$LEDGER_TEST_DATABASE_URL npm run db:migrate:ledger
ANALYTICS_DATABASE_URL=$ANALYTICS_TEST_DATABASE_URL npm run db:migrate:analytics
LEDGER_TEST_DATABASE_URL=postgresql://... \
  QUEUE_TEST_DATABASE_URL=postgresql://... \
  ANALYTICS_TEST_DATABASE_URL=postgresql://... \
  npx vitest run apps/simopt/src/ingest/parity.integration.test.ts
```

It truncates all three stores and takes roughly 90 seconds (seed ~10s, drain of
16 × 2,000-event batches ~75s, comparison ~5s); never point it at the sandbox
databases. Run it on its own: it drops the queue's `pgboss` schema and truncates
the analytics store, so it cannot share a disposable store pair with the
consumer integration suite (`npx vitest run apps/simopt/src/ingest` runs both
files concurrently).

### Pipeline-state integration suite

`src/pipeline/pipeline.integration.test.ts` is the acceptance test for health and
the data summary. It drives the real service against disposable
`db-control`/`db-analytics`/`db-queue` stores and a **mock ledger** that serves the
ledger's `GET /health` body, so lag is exercised through the same HTTP seam the
split uses. It is skipped unless all three store URLs are set:

```bash
CONTROL_DATABASE_URL=$CONTROL_TEST_DATABASE_URL npm run db:migrate:control
ANALYTICS_DATABASE_URL=$ANALYTICS_TEST_DATABASE_URL npm run db:migrate:analytics
CONTROL_TEST_DATABASE_URL=postgresql://... \
  ANALYTICS_TEST_DATABASE_URL=postgresql://... \
  QUEUE_TEST_DATABASE_URL=postgresql://... \
  npx vitest run apps/simopt/src/pipeline
```

Cases: health `200` with all three stores on an empty caught-up sandbox; summary
and health reporting **positive lag** after events are published but before they
are drained; **zero lag** plus caught-up dataset metadata, watermark, and
processed count after the drain; an unreachable and an unset ledger reported as
`unknown` with `lag: null` while the endpoint stays `200`; and health `503` when
control, analytics, or the queue is unreachable. It truncates all three stores, so
none of the URLs may point at the sandbox databases.

## Ingest watermark and lag

`IngestState` (single row, id `current`) is the pipeline watermark:

| Field | Meaning |
| --- | --- |
| `lastProcessedEventAt` | Publication time of the newest event the consumer has fully applied. Advances monotonically (`GREATEST`), so a late batch cannot rewind it. |
| `processedEventCount` | Applied **events**. A duplicate delivery counts again; the counter only increments. |
| `lastEventId` | `eventId` of the event that carried `lastProcessedEventAt`. |
| `updatedAt` | Last watermark write. |

`FeatureMeta` (single row, id `current`) is the analytics dataset identity: feature
version, deterministic fingerprint, seed, distinct row count, last transaction
time, label as-of, and risk-engine version. It is `null` until the first batch
lands.

**Lag is defined as**

```
lag = max(0, ledger transactions − analytics feature rows)
```

i.e. the number of committed ledger transactions that have no analytics feature
row yet — the undrained events. There is no separate "pending events" field
because that is the same count. The processed-event counter is deliberately *not*
used: duplicate deliveries inflate it, while the row count is idempotent by
construction (one live `PolicyFeatureRow` per `transactionId`). Queue depth is not
used either: failed jobs (`retryLimit: 0`, terminal) and never-published events are
indistinguishable from the queue side.

Consequences:

- publishing events without draining shows a **positive** lag;
- a complete drain shows **zero**, because the row count then equals the ledger
  transaction count (asserted by the parity and pipeline-state suites);
- a lost event is a *permanent* visible lag — the spec's "loss leaves a gap";
- a feature-row surplus (a truncated ledger mid-reset) clamps to `0` instead of a
  negative lag; both counts stay in the body;
- **an unknown ledger reports `lag: null`, never `0`** — see below.

### The ledger is a peer, not a store

Simopt owns `db-control`, `db-analytics`, and (for queue operations) `db-queue`;
it never reads `db-ledger`. Ledger totals come from the ledger service's
`GET /health` body at `LEDGER_URL` (its only totals surface today), with a 2 s
round-trip budget — the reads run in parallel with the analytics reads, so a dead
ledger costs one timeout, not a cascade. A missing `LEDGER_URL`, a refused
connection, a timeout, a non-200 answer, or a body without totals all resolve to
`ledger.status: "unknown"` with the reason, and `lag: null`:

- **health stays `200`** — the ledger is a peer, so its outage must not make the
  simopt container unhealthy and restart-loop;
- **lag is `null`, not `0`** — "unmeasured" and "caught up" must not look the same;
- every ledger field is `null` and `ledger.error` carries the reason.

Rejected alternatives: reading `db-ledger` directly (breaks store ownership);
adding a `/totals` endpoint to the ledger in this task (more surface for a number
the health body already carries); treating the ledger as a simopt store (couples
the two services' health).

## `GET /health`

Probes each store with `SELECT 1` (control, analytics, queue) and, when all three
answer, reads `db-analytics` (`FeatureMeta`, `IngestState`, feature-row count and
totals) and the ledger totals in parallel. The probe and the reads are separate
clients, so a slow ingest batch cannot starve health.

When `CLICKHOUSE_URL` is set, the response also carries a `clickhouse` block with
`{ name, envVar, ok, latencyMs, error? }` from the same `SELECT 1` probe. Phase 1
treats it as advisory — it is reported on both the 200 and 503 bodies and never
changes the status code, because the Postgres analytics store is still what every
read and the consumer use.

`200` when every probe and the analytics reads succeed:

```json
{
  "ok": true,
  "service": "simopt",
  "version": "0.1.0",
  "control": "up",
  "analytics": "up",
  "queue": "up",
  "stores": [
    { "name": "control", "envVar": "CONTROL_DATABASE_URL", "ok": true, "latencyMs": 2 },
    { "name": "analytics", "envVar": "ANALYTICS_DATABASE_URL", "ok": true, "latencyMs": 2 },
    { "name": "queue", "envVar": "QUEUE_DATABASE_URL", "ok": true, "latencyMs": 1 }
  ],
  "dataset": {
    "featureVersion": "features-v1",
    "fingerprint": "63ada325…d7fb",
    "seed": 1337,
    "rowCount": 30010,
    "lastTransactionAt": "2025-11-30T23:56:00.000Z",
    "labelAsOf": "2026-02-28T23:59:59.999Z",
    "riskEngineVersion": "risk-engine-sim@1",
    "calibration": null,
    "updatedAt": "2026-01-02T03:04:05.000Z"
  },
  "ingest": {
    "lastProcessedEventAt": "2025-11-30T23:56:01.000Z",
    "processedEventCount": 30010,
    "lastEventId": "8e0c…",
    "updatedAt": "2026-01-02T03:04:05.000Z"
  },
  "featureRows": 30010,
  "ledger": {
    "status": "up",
    "transactions": 30010,
    "employees": 107,
    "merchants": 207,
    "departments": 8,
    "totalAmountCents": 464058200,
    "lastTransactionAt": "2025-11-30T23:56:00.000Z",
    "seed": 1337,
    "featureVersion": "features-v1",
    "fingerprint": "63ada325…d7fb",
    "rowCount": 30010,
    "seededAt": "2026-01-02T03:04:05.000Z"
  },
  "lag": 0
}
```

An empty (never ingested) analytics store is healthy: `dataset: null`, a zeroed
`ingest` block, `featureRows: 0`, and a lag equal to the ledger transaction count.
`ingest` always uses the zero state instead of `null`, so consumers need no
special case for a missing `IngestState` row.

`503` when any of simopt's own stores is unset or unreachable, or when the
analytics reads fail after the probe passed:

```json
{
  "ok": false,
  "service": "simopt",
  "version": "0.1.0",
  "control": "up",
  "analytics": "up",
  "queue": "down",
  "error": "queue store unavailable: QUEUE_DATABASE_URL is not set",
  "stores": [
    { "name": "control", "envVar": "CONTROL_DATABASE_URL", "ok": true, "latencyMs": 2 },
    { "name": "analytics", "envVar": "ANALYTICS_DATABASE_URL", "ok": true, "latencyMs": 2 },
    { "name": "queue", "envVar": "QUEUE_DATABASE_URL", "ok": false, "latencyMs": 0, "error": "QUEUE_DATABASE_URL is not set" }
  ]
}
```

A failure response reports store status only — no dataset, watermark, or lag, so a
half-readable service never publishes numbers it could not read. The ledger being
unknown is **not** a failure: that case is a `200` with `ledger.status: "unknown"`
and `lag: null`.

A missing store URL does not stop the process: the service boots, health reports
that store as down, and it flips to `200` once all three stores are reachable.

## `GET /api/data/summary`

The dataset read model of both web screens — the data screen and the dashboard
(the Next rewrites of task 5.1 forward `/api/*` here). `200`:

```json
{
  "dataset": {
    "featureVersion": "features-v1",
    "fingerprint": "63ada325…d7fb",
    "seed": 1337,
    "rowCount": 30010,
    "lastTransactionAt": "2025-11-30T23:56:00.000Z",
    "labelAsOf": "2026-02-28T23:59:59.999Z",
    "riskEngineVersion": "risk-engine-sim@1",
    "calibration": null,
    "updatedAt": "2026-01-02T03:04:05.000Z"
  },
  "labels": {
    "labelAsOf": "2026-02-28T23:59:59.999Z",
    "labeledRows": 30010,
    "unknownRows": 0,
    "coverage": 1
  },
  "stories": [
    {
      "transactionId": "txn_story_gambling",
      "occurredAt": "2025-11-26T14:00:00.000Z",
      "employeeName": "Story gambling",
      "merchantName": "Story gambling vendor",
      "merchantCategory": "gambling",
      "amountCents": 20000,
      "riskOutcome": "bad",
      "riskType": "blocked_category",
      "outcomeSource": "audit_finding",
      "labelMaturedAt": "2026-02-24T14:00:00.000Z",
      "riskScore": 80
    }
  ],
  "policy": {
    "id": "pol_corp_spend",
    "name": "Corporate spend policy",
    "activeVersion": {
      "id": "pv_baseline",
      "version": 1,
      "status": "active",
      "metrics": {
        "reviewRate": 0.579,
        "badApprovalRate": 0.118,
        "denyRate": 0.061,
        "reviewCostCents": 21207200
      },
      "configHash": "8f0c…"
    }
  },
  "transactions": {
    "count": 30010,
    "amountCents": 464058200,
    "firstAt": "2025-01-02T08:00:00.000Z",
    "lastAt": "2025-11-30T23:56:00.000Z",
    "stories": 10
  },
  "featureRows": 30010,
  "ingest": {
    "lastProcessedEventAt": "2025-11-30T23:56:01.000Z",
    "processedEventCount": 30010,
    "lastEventId": "8e0c…",
    "updatedAt": "2026-01-02T03:04:05.000Z"
  },
  "ledger": {
    "status": "up",
    "transactions": 30010,
    "employees": 107,
    "merchants": 207,
    "departments": 8,
    "totalAmountCents": 464058200,
    "lastTransactionAt": "2025-11-30T23:56:00.000Z",
    "seed": 1337,
    "featureVersion": "features-v1",
    "fingerprint": "63ada325…d7fb",
    "rowCount": 30010,
    "seededAt": "2026-01-02T03:04:05.000Z"
  },
  "lag": 0
}
```

- `transactions` is the analytics store's own aggregate, not the ledger's:
  `count` equals `featureRows` (one live row per delivered transaction), and
  `firstAt`/`lastAt` are the occurrence window of the **present** rows.
- `dataset` is `null`, `labels` is `null`, `stories` is `[]`, and every count is
  `0` before anything is ingested — a missing seed is reported, never an error.
- `labels` is the label coverage of `dataset` (task 5.2a): rows that are matured
  by the existing 90-day rule (`occurredAt <= labelAsOf − 90 days`) **and** carry
  a decided stored label (`bad`/`clean`), out of `dataset.rowCount`. It is the
  number the pre-split `loadDatasetMetadata` helper computed for the dashboard and
  the data screen; a row still inside its window is unknown and never counted as
  clean.
- `stories` is the dashboard's "policy cases" sample (task 5.2a): up to seven
  story transactions ordered by `occurredAt` descending, each with the stored
  label view at the dataset label date (a row whose maturity is after that date is
  reported `unknown`/`pending` with its maturity date) and the report-only
  `riskScore` (`0` when the payload carried none).
- `policy` is the control store's first policy by `createdAt` — the pre-split
  summary query — with its active version's stored `metrics` and `configHash`, or
  `null` when the control store holds no policy. It is a live read of `db-control`,
  not a value cached from the seed.
- `ledger.status: "unknown"` (with `lag: null` and every ledger total `null`)
  means the ledger service could not be read; the analytics half of the summary is
  still reported.

Failures use the stable envelope `{ error: { code, message, details? } }`:

| Status | `code` | When |
| --- | --- | --- |
| 503 | `STORE_UNAVAILABLE` | `ANALYTICS_DATABASE_URL` is unset or unreachable, or the reads fail. The summary is derived from analytics, so there is nothing honest to report without it. The same status/code reports a `CONTROL_DATABASE_URL` that cannot be read for the policy block. |
| 500 | `SUMMARY_FAILED` | An unexpected failure while assembling the body. |

## Policy API, simulation, evaluation, and optimization

The pre-split Next.js `/api/policies*`, `/api/simulate`, `/api/evaluate`, and
`/api/optimize` handlers are served by simopt at the same paths with the same
payloads and response bodies. Policies and versions are read and written only in
`db-control`; simulation, evaluation, and optimization read feature rows, dataset
metadata, and labels only in `db-analytics`. The ledger is not involved.

### `GET /api/policies`, `GET /api/policies/:id`

`200 { policies }` with every policy, its `activeVersion`, and its `versions`
ordered by version descending (oldest policy first, exactly the pre-split query).
The detail route is `200 { policy }` or `404 POLICY_NOT_FOUND`. Both answer
`503 STORE_UNAVAILABLE` when `CONTROL_DATABASE_URL` is unset and
`500 POLICIES_FAILED` / `500 POLICY_READ_FAILED` for an unexpected read failure.

### `POST /api/policies/:id/versions`

Body `{ "config": <policy config>, "note"?: string }`. The configuration is the
fixed `@spendlab/domain/policy` schema; an invalid body is `400 INVALID_PAYLOAD`
with the Zod issues in `details`, and an unknown policy is `404 POLICY_NOT_FOUND`.
The route computes the full-dataset metrics from the analytics rows, creates one
immutable draft with the next version number, the SHA-256 config hash, the note
(`"Draft version"` by default), and returns `201 { version }`. Saving never
touches an existing version and never activates the draft.

### `POST /api/policies/:id/activate`

Body `{ "versionId": string }`. `200 { policy }` with the updated policy. The
pure lifecycle decision is unchanged: unknown policy/version → `404`,
cross-policy version or a non-draft → `400` (`VERSION_NOT_IN_POLICY`,
`VERSION_NOT_ACTIVATABLE`), the already-active version → `200` with no write.
Activation archives the previous active, sets the draft active, and moves the
policy pointer in one control-store transaction; configuration, hash, note, and
stored metrics never change.

### `GET /api/policies/:id/compare?from=<n>&to=<n>`

`200 { from, to, diffs }`, where `diffs` is the structural `diffPolicy` output
(`path`, `before`, `after`, `direction`, `label`). A non-numeric version is
`400 INVALID_QUERY`; an unknown version (including a missing query, which the
pre-split handler parsed as `0`) is `404 POLICY_VERSION_NOT_FOUND`.

### `POST /api/simulate`

Body: required `policyVersionId`; optional `baselineVersionId`, `from`, `to`,
`asOf`. The replay is synchronous and stateless: one compact decision per row,
full metrics, optional baseline metrics, flips (total, destination counts, first
50), and a `dataset` block. `asOf` defaults to the dataset's last transaction,
`to` is capped at `asOf`, rows are evaluated in occurrence order, and no run
record, job, progress, or cancel exists.

The response's `dataset` block is the pre-split one plus the pipeline state the
split's `policy-simulation` delta requires:

```json
"dataset": {
  "featureVersion": "features-v1",
  "fingerprint": "63ada325…d7fb",
  "rows": 30010,
  "asOf": "2025-11-30T23:56:00.000Z",
  "from": "2025-01-01T00:00:00.000Z",
  "to": "2025-11-30T23:59:59.999Z",
  "labelAsOf": "2026-02-28T23:59:59.999Z",
  "labeledRows": 30010,
  "unknownRows": 0,
  "coverage": 1,
  "ingest": { "lastProcessedEventAt": "…", "processedEventCount": 30010, "lastEventId": "…", "updatedAt": "…" },
  "lag": 0
}
```

Errors: `400 INVALID_PAYLOAD` / `INVALID_DATE` / `INVALID_RANGE`,
`404 POLICY_VERSION_NOT_FOUND` / `BASELINE_VERSION_NOT_FOUND`,
`422 DATASET_NOT_SEEDED`, `500 SIMULATION_FAILED`.

### `GET /api/evaluate?policyVersionId=&transactionId=`

`200 { row, decision, policyVersion }`: the complete feature row (every policy
input, the label fields, and the report-only risk-engine score with its
provenance), the full decision with every explanation, and the version identity.
A missing parameter is `400 INVALID_QUERY`; an unknown version or transaction is
`404`; anything else is `500 EVALUATION_FAILED`.

### `POST /api/optimize`

Body: required `baselineVersionId`; optional `labelAsOf`, `knobIds`, thresholds,
seed, and budgets (defaults `0.3`, `0.2`, `0.05`, `0.01`, `0.01`, `1337`, `300`,
`20000`, exactly the pre-split schema). The search runs synchronously in the
request and returns the complete contract (baseline/candidate configs with train,
validation, and full metrics, hash, score, feasibility, diffs, flips, history,
warnings, budget, selected knobs, thresholds, seed, algorithm version). The
`dataset` block carries the same `ingest` and `lag` fields as simulation.
Errors: `404` unknown baseline, `400 INVALID_PAYLOAD` / `INVALID_DATE` /
`NO_KNOBS_SELECTED`, `422 DATASET_NOT_SEEDED` / `INSUFFICIENT_DATA` /
`INSUFFICIENT_LABELED_DATA`, and `500 OPTIMIZATION_FAILED`.

### Labels in the analytics store

The split removed the `OutcomeEvent` table: the ledger derives each transaction's
label at `DEFAULT_LABEL_AS_OF` (`2026-02-28T23:59:59.999Z`) and ships it in the
`TransactionCreated` v1 payload, and the analytics row stores `riskOutcome`,
`riskType`, `outcomeSource`, and `labelMaturedAt`. Simulation, evaluation, and
optimization build the label view from those columns: a row whose maturity
(`labelMaturedAt`, or `occurredAt + 90 days` when absent) is after the requested
label date is `unknown`; otherwise the stored label applies. That is exactly the
old `deriveLabels` result for the seeded dataset, where a bad outcome is observed
at maturity and a clean override one day after occurrence, so the default run
still reports 57.9% review, 11.8% bad approvals, 6.1% deny, and $212,072 review
cost. Labels are attached only when metrics and response views are built; they
never enter `PolicyContext` or the evaluator.

### Baseline policy seed (`npm run db:seed:simopt`)

The baseline is created by an explicit command, not by reset:

```bash
CONTROL_DATABASE_URL=… ANALYTICS_DATABASE_URL=… npm run db:seed:simopt
```

It computes the baseline metrics from the **drained** analytics store and writes
`pol_corp_spend` ("Corporate spend policy", the pre-split description),
`pv_baseline` (version 1, the default configuration, its config hash,
`status: "active"`, the computed metrics, note "Seeded baseline"), and the
policy's `activeVersionId`. It refuses to write without feature rows or when the
feature-row count disagrees with `FeatureMeta.rowCount`: metrics are never stored
without the rows they describe. It is idempotent: a second run verifies the
policy, version, hash, and pointer and reports
`created: { policy: false, version: false }`; it never rewrites an existing
baseline or an existing activation history, and a conflicting config hash fails
with `BASELINE_CONFIG_MISMATCH`.

**When it runs.** Initialization order is: migrate `db-ledger`, `db-control`, and
`db-analytics`; `npm run db:seed:ledger`; drain the published events (`POST
/admin/drain`, or the consumer catching up); then `npm run db:seed:simopt`. The
Compose `init` service runs exactly that sequence, and `scripts/e2e.ts` starts
against the resulting baseline and relies on `POST /api/data/reset` restoring it —
reset deletes every non-baseline version and re-points the policy at `pv_baseline`,
so e2e never reseeds the policy (see *Active policy behavior*).

### API contract suite

`src/api.integration.test.ts` runs the whole real topology against four disposable
Postgres 16 stores: it seeds the ledger (30,010 transactions and events), drains
them, runs the baseline seed command twice, and drives every route over
`app.inject`. It asserts the documented demo numbers (57.9% / 11.8% / 6.1% /
$212,072; optimizer 7 evaluations to 20.4% review, 5.8% bad approvals, 6.1%
deny), the policy lifecycle and compare, 30,010-row simulations, evaluation, all
400/404/422 paths, deterministic repeats, and seed idempotence. It is skipped
unless `LEDGER_TEST_DATABASE_URL`, `CONTROL_TEST_DATABASE_URL`,
`ANALYTICS_TEST_DATABASE_URL`, and `QUEUE_TEST_DATABASE_URL` are set:

```bash
LEDGER_DATABASE_URL=$LEDGER_TEST_DATABASE_URL npm run db:migrate:ledger
CONTROL_DATABASE_URL=$CONTROL_TEST_DATABASE_URL npm run db:migrate:control
ANALYTICS_DATABASE_URL=$ANALYTICS_TEST_DATABASE_URL npm run db:migrate:analytics
LEDGER_TEST_DATABASE_URL=postgresql://... \
  CONTROL_TEST_DATABASE_URL=postgresql://... \
  ANALYTICS_TEST_DATABASE_URL=postgresql://... \
  QUEUE_TEST_DATABASE_URL=postgresql://... \
  npx vitest run apps/simopt/src/api.integration.test.ts
```

It takes about three minutes and truncates all four stores; never point it at the
sandbox databases.

## `POST /admin/drain`

Processes everything currently queued, synchronously, and returns when the queue
comes back empty. It is the golden path's readiness seam — the alternative was
`scripts/e2e.ts` polling lag, which is racy and contradicts the no-polling
stance — and it is **not** a job: no body, no run id, no progress endpoint, no
status URL, no cancel. The response is the outcome.

What it does:

1. pauses the ingestion loop if it is running (`stop()`), so the drain is the only
   fetcher and the counts it reports describe the state it just produced;
2. fetches and applies ordered micro-batches of **2,000** events (see below) until
   a fetch returns nothing, at most 64 fetches (128,000 events) so a runaway
   producer cannot hold the request open;
3. resumes the loop if it paused it — on success and on failure;
4. reads `db-analytics` and the ledger, and reports rows and lag.

`200`:

```json
{
  "ok": true,
  "processed": 30010,
  "received": 30010,
  "dropped": 0,
  "batches": 16,
  "featureRows": 30010,
  "fingerprint": "63ada325…d7fb",
  "lag": 0,
  "durationMs": 80222
}
```

- `processed` counts applied events; `received` is `processed + dropped`, and a
  dropped event (unknown version or invalid payload) is a completed job that
  leaves a permanent gap;
- `batches` counts the fetches that returned jobs (`0` on an empty queue);
- `featureRows` and `fingerprint` are the store *after* the drain, and `lag` is
  the pipeline's own definition (`max(0, ledger transactions − feature rows)`,
  `null` when the ledger is unknown). A complete drain is `lag: 0`.
- `500 { error: { code: "DRAIN_FAILED", message } }` when a batch or the analytics
  read fails. The failed batch is terminal (`retryLimit: 0`); re-running the drain
  is the recovery path, and whatever is left shows up as lag.

### Why 2,000 events per batch

The feature pipeline recomputes every computed column of the feature version from
the persisted rows after each micro-batch, so a drain of `N` events in batches of
`B` costs `O(N² / B)` row computations. The consumer's steady-state 100 would pay
**301** recomputes for the 30,010-event seed; 2,000 pays **16**, which is also the
ledger seed's own publish batch, so a reset's drain consumes exactly the batches
the republish produced. Measured on this machine: 30,010 events in 16 × 2,000
batches take **~77–80 s** (the parity suite's 16 × 2,000 drain is the same
number), against minutes at 100. Larger batches buy little — the upsert work is
unchanged, only the per-batch recompute shrinks (5,000 would be 7 recomputes) —
while each batch becomes one bigger Postgres transaction with a 120 s budget
(`BATCH_TRANSACTION_TIMEOUT_MS`) and one bigger unit of loss, so 2,000 stays.

A drain assumes this service is the only consumer of `transaction-created`, which
is what the deployment has (one simopt). A second consumer makes the reported
counts a moving target, and two concurrent recomputes can interleave into a store
that matches neither.

## `POST /admin/reset` and `POST /api/data/reset`

The sandbox's way back to the baseline, orchestrated across both services.
`/admin/reset` is the internal path the golden path and `scripts/e2e.ts` call;
`/api/data/reset` is the product path the data screen calls through the Next
rewrites. One implementation, one body, one error envelope.

Fixed order — every step depends on the previous one:

1. **Pause ingestion.** The consumer's loop stops, so nothing applies an event
   while analytics is truncated and the queue is rewritten.
2. **Purge the queue** (`db-queue`): `deleteAllJobs` on `transaction-created`, with
   the pre-purge row count (`pgboss.job`, completed-but-unarchived rows included)
   reported as `cleared.purgedEvents`. The ledger purges again before it
   republishes, so the events that survive are exactly the new stream.
3. **Truncate analytics** (`db-analytics`): `PolicyFeatureRow`, `FeatureMeta`, and
   `IngestState`, so neither the dataset metadata nor the watermark survives a
   reseed they do not describe. `cleared.featureRows` and
   `cleared.processedEvents` report what was there.
4. **Restore the seeded baseline** (`db-control`): delete every non-baseline
   version of `pol_corp_spend` (drafts and any version an activation promoted) plus
   the drafts of any other policy, re-activate `pv_baseline`, and re-point the
   policy's `activeVersionId` at it, all in one transaction. Reported as
   `cleared.drafts`, `cleared.versions`, and `cleared.baselineRestored`. See
   *Active policy behavior*.
5. **Reset the ledger** (`POST /admin/reset` at `LEDGER_URL`): the ledger truncates,
   reseeds the deterministic 30,010 transactions through its own ingest path, and
   republishes one event per row. Simopt never writes `db-ledger`; the ledger's
   summary (fingerprint, counts, events published) is returned verbatim as
   `ledger`.
6. **Drain** the republished stream synchronously with the consumer still paused
   (the `POST /admin/drain` loop above), so the response describes a clean
   analytics state. The reset returns only when analytics holds one feature row
   per reseeded transaction: `drain.processed` counts the events, `drain.batches`
   the fetches, `drain.lag` is `0`.
7. **Resume ingestion**, on success and on failure.

`200`:

```json
{
  "ok": true,
  "cleared": { "purgedEvents": 30010, "featureRows": 30012, "processedEvents": 30012,
               "drafts": 2, "versions": 3, "baselineRestored": true },
  "ledger": {
    "dataset": {
      "seed": 1337,
      "featureVersion": "features-v1",
      "fingerprint": "63ada325…d7fb",
      "transactions": 30010,
      "employees": 107,
      "merchants": 207,
      "departments": 8,
      "totalAmountCents": 464058200,
      "seededAt": "2026-01-02T03:04:05.000Z",
      "lastTransactionAt": "2025-11-30T23:56:00.000Z"
    },
    "events": { "purged": 0, "published": 30010, "failed": 0 },
    "durationMs": 11185
  },
  "drain": { "ok": true, "processed": 30010, "received": 30010, "dropped": 0,
             "batches": 16, "featureRows": 30010, "fingerprint": "63ada325…d7fb",
             "lag": 0, "durationMs": 80222 },
  "lag": 0,
  "durationMs": 91614
}
```

**Timing.** A reset blocks for the seed plus the drain: **~90 s** on this machine
for the 30k dataset with the services running side by side
(`ledger.durationMs` ≈ 11–13 s, `drain.durationMs` ≈ 77–80 s, `durationMs` ≈
89–93 s across the verified runs; ~120 s per case when the ledger process runs
beside the test runner; **166–194 s** end to end through the web proxy in the
Compose stack, per task 7.1 — still inside the proxy's 240 s `proxyTimeout`). The
data screen's reset control is therefore a deliberate blocking action, and the e2e
reaches zero lag deterministically without polling.

**Verification** — after the drain the reset refuses to report success unless the
store really is the baseline. A mismatch is a `500`, not a warning:

- `drain.featureRows` must equal `ledger.dataset.transactions`;
- `drain.fingerprint` must equal `ledger.dataset.fingerprint` (the deterministic
  dataset identity, `63ada325…d7fb`);
- `drain.lag` must be `0` (or `null` only when the ledger peer cannot be re-read,
  in which case the two checks above already proved the state).

`drain.processed` is reported and logged but not asserted: it says who applied the
events, and the reset is judged on the state it produces.

**Failures** use the stable envelope with `500 RESET_FAILED`, and the message
names the step (`queue purge failed: …`, `analytics truncate failed: …`,
`control reset failed: …`, `ledger reset failed: …`, `drain failed: …`).
There is no cross-store transaction and no rollback, so a failure leaves the
stores partially reset. **Re-running the reset is the recovery path** — it starts
by emptying what it rewrites. A reset never touches `db-ledger` directly, the old
root database, or any store outside control/analytics/queue/ledger.

### Active policy behavior

Reset restores the sandbox's *seeded baseline*, not just a draft-free store. In one
`db-control` transaction it deletes every version of the baseline policy except
`pv_baseline`, deletes drafts of any other policy, sets `pv_baseline` back to
`active`, and re-points the policy's `activeVersionId` at it:

- **the seeded baseline policy and version survive.** The baseline is created by
  `npm run db:seed:simopt` (see *Baseline policy seed*), not by reset, so the reset
  keeps exactly the policy/version it cannot recreate;
- **every other baseline-policy version is removed**, whatever its status: drafts
  the optimizer accepted or the editor saved, and any version an activation
  promoted. A reset after an activation must not leave the promoted draft active
  (that was the pre-7.1 behavior: drafts only, so the e2e's activated draft
  survived the reset). Activation history is experiment state and is not replayed;
  the reset reports the removed rows as `cleared.versions` and
  `cleared.baselineRestored: true`;
- **drafts of any other policy are removed** by the old draft-only rule, and such a
  policy's active version is left alone: reset cannot recreate a policy it did not
  seed. The product has no policy-create route, so this only affects tests;
- a `Policy` row is never deleted, and `pv_baseline`'s config, hash, metrics, note,
  and `createdAt` are never rewritten. If the baseline seed never ran, the reset
  clears what it can and reports `cleared.baselineRestored: false` — it does not
  claim a restore it could not perform.

Order matters inside the transaction: deleting the active version fires the
pointer's `ON DELETE SET NULL`, so the delete runs first and the pointer update
after it; the statements are executed sequentially on one checked-out client for
exactly that reason. A read-back in the same transaction reports whether the
baseline really is active again.

Activation itself is unchanged: unknown → 404, cross-policy/non-draft → 400,
already-active → 200 with no write, one active version per policy, previous active
archived in the same transaction.

A reset assumes this service is the only consumer of `transaction-created`: the
pause stops *its* loop, not another process's. A second consumer would keep
applying the republished stream, and the verification above would report the
mismatch instead of claiming a clean sandbox.

### Drain/reset integration suite

`src/admin/reset.integration.test.ts` is the acceptance test for 4.6. It spawns
the **real ledger service** (`apps/ledger`) against a disposable `db-ledger` and
`db-queue`, builds the real simopt service against disposable
`db-control`/`db-analytics`/`db-queue` with `LEDGER_URL` pointing at it, and never
starts the ingestion loop — so the drain, not a background poller, does every
apply. Cases: a drain of the seeded 30,010-event backlog (`processed: 30010`,
`batches: 16`, `lag: 0`, reference fingerprint); the product reset clearing the
queue and analytics and restoring the seeded baseline **after an activation**
(the promoted draft is deleted, `pv_baseline` is active again, and
`cleared.versions`/`cleared.baselineRestored` report it), leaving
`cleared.featureRows`/`FeatureMeta`/`IngestState` at 30,010 with the reference
fingerprint; the internal reset twice more (idempotence, including a run with
nothing left to clear); a ledger that refuses the reset (`500 RESET_FAILED` with
the ledger's message); and a re-run recovering from it. It is skipped unless all
four URLs are set, and takes roughly ten minutes (five cases, each a 30k seed
plus a 30k drain):

```bash
LEDGER_DATABASE_URL=$LEDGER_TEST_DATABASE_URL npm run db:migrate:ledger
CONTROL_DATABASE_URL=$CONTROL_TEST_DATABASE_URL npm run db:migrate:control
ANALYTICS_DATABASE_URL=$ANALYTICS_TEST_DATABASE_URL npm run db:migrate:analytics
LEDGER_TEST_DATABASE_URL=postgresql://... \
  CONTROL_TEST_DATABASE_URL=postgresql://... \
  ANALYTICS_TEST_DATABASE_URL=postgresql://... \
  QUEUE_TEST_DATABASE_URL=postgresql://... \
  npx vitest run apps/simopt/src/admin/reset.integration.test.ts
```

It truncates all four stores, so none of the URLs may point at the sandbox
databases.

