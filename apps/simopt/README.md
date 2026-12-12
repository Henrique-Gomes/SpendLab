# Simulator/optimizer service

Fastify service that owns `db-control` and `db-analytics` and connects to
`db-queue` for queue operations only: ingestion consumer, ingest watermark and
lag, policy and policy-version API, synchronous simulation, evaluation,
optimization, health, drain, and reset.

> **Status: phase 4.4 feature pipeline and parity.** `GET /health` is the only
> route so far. `prisma/analytics/schema.prisma` and
> `prisma/control/schema.prisma` (each with its initial migration) define the
> `db-analytics` and `db-control` stores and their dedicated Prisma clients, and
> `npm run db:generate:analytics` / `npm run db:migrate:analytics` plus
> `npm run db:generate:control` / `npm run db:migrate:control` operate them. The
> `TransactionCreated` v1 consumer reads `db-queue` in ordered micro-batches,
> upserts `PolicyFeatureRow`, recomputes every computed feature column from the
> persisted rows, and advances the `IngestState` watermark in one transaction;
> watermark/lag reporting is 4.5, `POST /admin/drain` and `POST /admin/reset` are
> 4.6, and the policy/simulation/optimization API is 4.7.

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
npm run build:simopt           # typecheck (generates both Prisma clients) + esbuild bundle to dist/server.js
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
| `pollOnce()` | Fetches and applies exactly one ordered micro-batch and returns `{ received, processed, dropped }`. Used by tests, and the seam `POST /admin/drain` will use. |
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
risk-engine version), the ingest watermark, and the documented demo metrics
(57.9% review, 11.8% bad approvals, 6.1% deny, $212,072 review cost). It is
skipped unless all three URLs are set:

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
