# Simulator/optimizer service

Fastify service that owns `db-control` and `db-analytics` and connects to
`db-queue` for queue operations only: ingestion consumer, ingest watermark and
lag, policy and policy-version API, synchronous simulation, evaluation,
optimization, health, drain, and reset.

> **Status: phase 4.5 ingest watermark and lag.** `GET /health` and
> `GET /api/data/summary` are the routes so far. `prisma/analytics/schema.prisma`
> and `prisma/control/schema.prisma` (each with its initial migration) define the
> `db-analytics` and `db-control` stores and their dedicated Prisma clients, and
> `npm run db:generate:analytics` / `npm run db:migrate:analytics` plus
> `npm run db:generate:control` / `npm run db:migrate:control` operate them. The
> `TransactionCreated` v1 consumer reads `db-queue` in ordered micro-batches,
> upserts `PolicyFeatureRow`, recomputes every computed feature column from the
> persisted rows, and advances the `IngestState` watermark in one transaction.
> Health and the summary report the `FeatureMeta` dataset metadata, the ingest
> watermark, the feature-row count, the ledger totals, and lag.
> `POST /admin/drain` and `POST /admin/reset` are 4.6, and the
> policy/simulation/optimization API is 4.7.

## Environment

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `CONTROL_DATABASE_URL` | yes for a healthy service | — | `db-control` connection string (Compose: host port `5435`) |
| `ANALYTICS_DATABASE_URL` | yes for a healthy service | — | `db-analytics` connection string (Compose: host port `5436`) |
| `QUEUE_DATABASE_URL` | yes for a healthy service | — | `db-queue` connection string (Compose: host port `5434`); transport only |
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

The data screen's read model (the Next rewrites of task 5.1 forward `/api/*`
here). `200`:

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
  "policy": null,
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
- `dataset` is `null` and every count is `0` before anything is ingested — a
  missing seed is reported, never an error.
- `policy` is a placeholder for the active policy block, which task 4.7 adds with
  the control-plane read; it stays `null` so the data page can read one stable
  shape.
- The label-coverage fields the pre-split route derived (`labeledRows`,
  `unknownRows`, `coverage`) are not part of this block: they are a page-level
  derivation from `dataset.labelAsOf`, and task 5.2 adapts the data page when it
  moves to the HTTP fetch helper.
- `ledger.status: "unknown"` (with `lag: null` and every ledger total `null`)
  means the ledger service could not be read; the analytics half of the summary is
  still reported.

Failures use the stable envelope `{ error: { code, message, details? } }`:

| Status | `code` | When |
| --- | --- | --- |
| 503 | `STORE_UNAVAILABLE` | `ANALYTICS_DATABASE_URL` is unset or unreachable, or the reads fail. The summary is derived from analytics, so there is nothing honest to report without it. |
| 500 | `SUMMARY_FAILED` | An unexpected failure while assembling the body. |
