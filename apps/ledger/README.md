# Ledger service

Fastify service that owns `db-ledger`: transaction intake, the read-only master
data the transaction builder selects from, the deterministic seed loader, the
`TransactionCreated` v1 publisher, health, and reset.

> **Status: phase 3.4 health and reset, plus `manual-transaction`.** `POST
> /transactions`, `GET /master-data`, `GET /health`, and `POST /admin/reset` exist,
> backed by the ledger Prisma schema (`prisma/ledger/schema.prisma`) and its initial
> migration. Every committed row is published as one `TransactionCreated` v1 event
> to the pg-boss queue in `db-queue`, `npm run db:seed:ledger` loads the documented
> 30,010-row dataset through the ingest path, health reports both stores plus the
> seeded totals, and reset truncates the ledger, purges the queue, and reseeds.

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
specifier resolves from `src/` (tsx) and `dist/` (node). `build` and `typecheck`
run `db:generate` first, and the root `pretest` hook does the same, so a fresh
checkout compiles and tests without a manual step.

`build` type-checks the workspace and then bundles `src/server.ts` with esbuild
into a single `dist/server.js`. The service imports `@spendlab/domain`, which
ships TypeScript sources rather than a build — the deterministic seed needs it
for the label and risk-engine fields, and `POST /admin/reset` seeds in process —
so `tsc` alone cannot produce a runnable artifact: it preserves the package
specifiers, and plain Node cannot load a TypeScript package whose internal
imports are extensionless. esbuild resolves and inlines those sources at build
time, while `fastify`, `pg`, `pg-boss`, `zod`, and `#prisma` stay external and
resolve from `node_modules` at runtime, exactly as before.

## Environment

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `LEDGER_DATABASE_URL` | yes for a healthy service | — | `db-ledger` connection string (Compose: `db-ledger` on host port `5433`) |
| `QUEUE_DATABASE_URL` | no | — | `db-queue` connection string (Compose: `db-queue` on host port `5434`); pg-boss transport only |
| `PORT` | no | `4010` | HTTP port |
| `HOST` | no | `127.0.0.1` | Bind interface. Compose sets `0.0.0.0`; nothing publishes ports yet |

Store URLs are service-specific so one process never guesses which store a
shared `DATABASE_URL` meant. A missing `QUEUE_DATABASE_URL` does not stop the
service: intake still commits and answers 201 and the publish is reported as
lost, but `GET /health` reports the queue as down (503) and `POST /admin/reset`
fails — a service that cannot publish a single event is not healthy.

## Scripts

From the repository root:

```bash
npm run dev:ledger         # tsx watch src/server.ts
npm run build:ledger       # generate the Prisma client, typecheck, esbuild -> apps/ledger/dist
npm run start:ledger       # node dist/server.js
npm run db:generate:ledger # generate the ledger Prisma client
npm run db:migrate:ledger  # prisma migrate deploy against LEDGER_DATABASE_URL
npm run db:seed:ledger     # load the deterministic dataset through the ingest path
```

Or from `apps/ledger`: `npm run dev`, `npm run build`, `npm run bundle` (esbuild
only), `npm run typecheck`, `npm run start`, `npm run db:generate`,
`npm run db:migrate`, `npm run db:migrate:dev` (creates a new migration), and
`npm run db:seed`. The root `db:generate` generates all three Prisma clients and
the root `db:migrate` applies the two runtime chains (ledger, then control); the
third chain, `prisma/analytics`, is rollback-only and is not part of the runtime,
because the analytics store is ClickHouse (`npm run clickhouse:bootstrap`). Root
`db:seed` and `db:seed:ledger` are the ledger seed, and the baseline policy is
`npm run db:seed:simopt` after a drain. There is no single-app root schema.

The ledger app is type-checked and compiled with `module: ESNext` +
`moduleResolution: Bundler` because the deterministic seed consumes
`@spendlab/domain`, which ships TypeScript sources rather than a build. Every
relative import in the service still carries its `.js` extension, and the bundle
target is Node 22 (the image the targets build on).

## `POST /transactions`

Batch transaction intake. The whole batch is validated first, then committed in
one database transaction, then published event by event. This is the path the
deterministic seed loader and the later tests use, so the shapes below are the
stable contract.

### Request

`Content-Type: application/json`, at most 16 MiB (`MAX_BATCH_BODY_BYTES`).

```json
{
  "transactions": [
    {
      "id": "txn_000001",
      "occurredAt": "2025-01-14T10:32:00.000Z",
      "amountCents": 4200,
      "currency": "USD",
      "description": "Team lunch",
      "isStory": false,
      "employee": {
        "id": "emp_001",
        "name": "Avery Chen",
        "departmentId": "dep_eng",
        "departmentName": "Engineering",
        "seniority": "IC",
        "country": "US"
      },
      "merchant": {
        "id": "mer_001",
        "name": "Northwind meals 001",
        "category": "meals",
        "country": "US",
        "approvedVendor": false
      },
      "riskOutcome": "unknown",
      "riskType": "none",
      "outcomeSource": "pending",
      "labelMaturedAt": null,
      "riskScore": null,
      "riskEngineVersion": null,
      "riskScoreAsOf": null
    }
  ]
}
```

Transaction fields:

| Field | Type | Required | Default | Rules |
| --- | --- | --- | --- | --- |
| `id` | string | yes | — | Starts with a letter or digit; letters, digits, `.`, `_`, `:`, `-` only; max 128 chars. Unique inside a batch and against the ledger. |
| `occurredAt` | string | yes | — | ISO 8601 with an explicit timezone, e.g. `2025-01-14T10:32:00.000Z`. |
| `amountCents` | integer | yes | — | `1 .. 2147483647` (Postgres `Int`). No floats, no numeric strings. |
| `currency` | string | no | `USD` | Three uppercase ISO 4217 letters. |
| `description` | string | yes | — | Non-empty, max 500 chars, trimmed. |
| `isStory` | boolean | no | `false` | Demo story flag. |
| `employee` | object | yes | — | See below. |
| `merchant` | object | yes | — | See below. |
| `riskOutcome` | string | no | `unknown` | `unknown`, `bad`, or `clean`. |
| `riskType` | string | no | `none` | Non-empty, max 100 chars. |
| `outcomeSource` | string | no | `pending` | `unknown` → `pending`; `bad` → `chargeback` or `audit_finding`; `clean` → `manager_override` or `assumed_clean`. |
| `labelMaturedAt` | string \| null | no | `null` | ISO 8601 timestamp; required when `riskOutcome` is `bad` or `clean`. |
| `riskScore` | integer \| null | no | `null` | `0 .. 100`. `riskScore`, `riskEngineVersion`, and `riskScoreAsOf` must be provided together or all omitted. |
| `riskEngineVersion` | string \| null | no | `null` | Non-empty, max 100 chars. |
| `riskScoreAsOf` | string \| null | no | `null` | ISO 8601 timestamp. |

`employee` (master data, persisted under `Employee`/`Department`):

| Field | Type | Required | Rules |
| --- | --- | --- | --- |
| `id` | string | yes | Id rules as above. |
| `name` | string | yes | Non-empty, max 200 chars. |
| `departmentId` | string | yes | Id rules as above. |
| `departmentName` | string | yes | Non-empty, max 200 chars. Persisted as `Department.name`. |
| `seniority` | string | yes | Non-empty, max 100 chars. |
| `country` | string | yes | Two uppercase ISO 3166-1 letters (`US`, `GB`, ...). |

`merchant` (master data, persisted under `Merchant`):

| Field | Type | Required | Default | Rules |
| --- | --- | --- | --- | --- |
| `id` | string | yes | — | Id rules as above. |
| `name` | string | yes | — | Non-empty, max 200 chars. |
| `category` | string | yes | — | Non-empty, max 100 chars. |
| `country` | string | yes | — | Two uppercase ISO 3166-1 letters. |
| `approvedVendor` | boolean | no | `false` | Approved-vendor bypass input. |

The label and risk-engine fields travel in the `TransactionCreated` payload for
metrics only; they never enter `PolicyContext` or the evaluator. Derived
analytics fields (`hourOfDay`, `amountZscore`, velocity/duplicate counts,
new-merchant and country-mismatch flags, spend aggregates) are simopt's and are
**rejected** here as unknown fields.

Unknown fields are rejected at the body, transaction, employee, and merchant
levels, so a typo or an analytics-only column cannot silently reach the ledger.

### Master data

Master data is embedded in each row and derived from the batch:

- Departments, employees, and merchants referenced by accepted rows are inserted
  in the same database transaction as the transactions. Existing rows are reused.
- Within one batch, every reference to the same employee, merchant, or department
  must carry identical attributes. A conflict is a validation error (400).
- A reference that conflicts with master data already committed in the ledger is
  rejected with `400 MASTER_DATA_CONFLICT`; the ledger is the master-data source
  of truth and the batch persists nothing.
- Master data referenced only by duplicate rows is not written.

### Response

`201 Created` when the batch is valid:

```json
{ "accepted": 2, "rejected": 0 }
```

- `accepted` — rows inserted by this request; each one gets exactly one
  `TransactionCreated` v1 event.
- `rejected` — rows skipped because their `id` is already committed in the ledger.
  This is the only row-level reject. The first write wins and a rejected duplicate
  is never republished.

Batch-level errors use the stable envelope:

```json
{
  "error": {
    "code": "INVALID_BATCH",
    "message": "1 validation issue(s) in the batch; nothing was persisted",
    "details": [
      {
        "index": 1,
        "transactionId": "txn_000002",
        "field": "amountCents",
        "message": "amountCents must be between 1 and 2147483647"
      }
    ]
  }
}
```

`details` carries at most 100 issues; `message` reports the full count. `index` is
the zero-based row position, `transactionId` is present when the row had a usable
id, and `field` is the dot path inside the row.

| Status | Code | When |
| --- | --- | --- |
| `201` | — | Batch accepted; some rows may be duplicate rejects. |
| `400` | `EMPTY_BATCH` | `transactions` is an empty array. |
| `400` | `INVALID_BATCH` | Invalid JSON, non-object body, missing/non-array `transactions`, any invalid row, an id repeated inside the batch, or inconsistent master data inside the batch. Nothing is persisted. |
| `400` | `MASTER_DATA_CONFLICT` | Referenced master data conflicts with rows already committed. Nothing is persisted. |
| `503` | `STORE_UNAVAILABLE` | `LEDGER_DATABASE_URL` is unset or the database is unreachable. Nothing is persisted. |
| `500` | `INGEST_FAILED` | Unexpected persistence failure; the database transaction rolled back. Nothing is persisted. |

### Validation and atomicity decisions

- **Strict batch.** Any invalid row fails the whole batch with 400 and no writes.
  There is no partial acceptance of valid rows. The only reason `rejected` can be
  greater than zero is an id that is already committed.
- **Duplicate ids.** An id repeated *inside* one request is a malformed batch
  (400). An id that already exists in the ledger is a row-level reject in a 201
  response, and a re-post of a whole batch is therefore idempotent: `accepted`
  drops to zero and the ledger is unchanged.
- **One atomic write.** Duplicate lookup, master-data conflict checks,
  master-data inserts, and transaction inserts run in one interactive Postgres
  transaction. A conflict or any write failure rolls all of it back; a request
  can never leave a partially written batch or orphan master data.
- **Commit, then publish.** `createIngestService(writer, publisher)` resolves the
  write first and only then hands the committed rows, in request order, to the
  publisher. The publisher is a required dependency (no silent no-op) and the
  route depends on the `IngestService` interface, not on Prisma or the queue.
- **Seed reuse.** `npm run db:seed:ledger` calls `parseIngestRequest` and the
  ingest service in process for the 30,010 rows (see
  [Deterministic seed](#deterministic-seed-npm-run-dbseedledger)), so the seed
  goes through exactly the same validator and atomic writer as an HTTP batch and
  cannot bypass intake.

## `TransactionCreated` v1 publisher

Every committed transaction becomes exactly one pg-boss job on the
`transaction-created` queue in `db-queue`. The queue is transport only: it holds
ingestion events and nothing else, and the ledger never reads it back.

### Envelope

```json
{
  "eventType": "TransactionCreated",
  "schemaVersion": 1,
  "eventId": "1f0d5b3a-4a0f-4c4e-9d1f-0a6f3f1c2b7e",
  "publishedAt": "2025-01-14T10:32:00.120Z",
  "transaction": {
    "id": "txn_000001",
    "occurredAt": "2025-01-14T10:32:00.000Z",
    "amountCents": 4200,
    "currency": "USD",
    "description": "Team lunch",
    "isStory": false,
    "employee": {
      "id": "emp_001",
      "name": "Avery Chen",
      "departmentId": "dep_eng",
      "departmentName": "Engineering",
      "seniority": "IC",
      "country": "US"
    },
    "merchant": {
      "id": "mer_001",
      "name": "Northwind meals 001",
      "category": "meals",
      "country": "US",
      "approvedVendor": false
    },
    "riskOutcome": "unknown",
    "riskType": "none",
    "outcomeSource": "pending",
    "labelMaturedAt": null,
    "riskScore": null,
    "riskEngineVersion": null,
    "riskScoreAsOf": null
  }
}
```

- `schemaVersion` is `1`. A consumer that does not know the version drops the
  event instead of guessing at the payload.
- `eventId` is a fresh UUID per publication and is for tracing only; it is not an
  idempotency key. The consumer upserts by `transaction.id`.
- `publishedAt` is ISO 8601 and is identical for every event of one request.
- `transaction` is the committed row, with `Date` fields serialized to ISO
  strings. It carries the employee/department and merchant master data the
  consumer needs to build a feature row without calling back into the ledger, and
  the label/risk-engine fields for metrics only. Labels never enter policy
  context or the evaluator.
- Derived analytics inputs (hour of day, spend aggregates, velocity and duplicate
  counts, z-score, new-merchant and country-mismatch flags) are **not** in the
  payload; simopt computes them from its own feature rows.

### Queue settings

| Setting | Value | Why |
| --- | --- | --- |
| Queue | `transaction-created` in schema `pgboss` | One purpose: ingestion events |
| `retryLimit` | `0` (queue **and** every job) | No automatic redelivery, ever |
| `retryDelay` / `retryBackoff` | `0` / `false` | No backoff machinery to tune |
| Dead-letter queue | none | A failed or expired event is dropped, not moved |

The per-job `retryLimit: 0` matters because `createQueue` does not rewrite the
options of a queue that already exists: an older queue with pg-boss's default
`retryLimit: 2` cannot resurrect retries for these events.

pg-boss creates and migrates its own `pgboss` schema on the first publish, so
`db-queue` needs no Prisma chain and no bootstrap step. The publisher connects
lazily and is producer-only (`supervise: false`, `schedule: false`,
`registerInstance: false`, `max: 2`).

### Failure semantics

Ingestion is fire-and-forget:

- Publishing happens **after** the Prisma commit and never inside it. A publish
  error cannot roll back the batch or change the response.
- A failed publish is logged (`TransactionCreated publish failed; committed
  transactions are retained and the events are lost`), counted in the service
  result, and otherwise ignored. The request still answers
  `201 { "accepted": n, "rejected": m }`.
- There is no outbox, relay, retry, or dead-letter queue. A committed transaction
  whose event was lost is a permanent analytics gap by design.
- Events are inserted in chunks of 100 jobs per `insert` so a large seed batch
  does not build one unbounded statement; a chunk that fails loses only its own
  events.
- A `QUEUE_DATABASE_URL` that is unset or unreachable is the same kind of
  failure: the batch commits, the request succeeds, and the loss is logged. A
  failed pg-boss start is not cached, so the next batch opens a fresh connection.

The publisher never waits for a consumer and the ledger has no read path into the
queue. `POST /transactions` awaits the enqueue itself (so a returned 201 means
the events are in the queue), which is what makes the seed and the golden-path
drain deterministic.

## Deterministic seed (`npm run db:seed:ledger`)

The ledger owns the seed. `npm run db:seed:ledger` generates the documented
dataset and loads it through the ingest path, so every committed transaction is
published exactly once as a `TransactionCreated` v1 event.

### What it generates

| Property | Value |
| --- | --- |
| RNG seed | `1337` (`mulberry32`, fixed draw order, no `Math.random`, no `Date.now`) |
| Feature version | `features-v1` |
| Occurrence window | 2025-01-01 → 2025-11-30 |
| Transactions | 30,010 (29,992 base + 10 story + 8 support) |
| Employees | 107 (100 generated + 7 story employees) |
| Merchants | 207 (200 generated + 7 story merchants) |
| Departments | 8 |
| Merchant categories | 9 |
| Total spend | $4,640,582.00 (464,058,200 cents) |
| Ledger fingerprint | `63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb` |

The generator is a verbatim port of the pre-split `apps/web/src/lib/seed.ts`
(generator, constants, and draw order) into `src/seed/dataset.ts`. Do not reorder
a draw without expecting a different fingerprint.

### How it loads

- `src/seed/dataset.ts` — pure generator. It also builds the reference feature
  rows **in memory** to derive the outcome labels (synthetic outcome events →
  `deriveLabels` at `DEFAULT_LABEL_AS_OF`, 2026-02-28) and the risk-engine score
  (`risk-engine-sim@1`), exactly as the pre-split seed did.
- `src/seed/seed.ts` — validates each 2,000-row batch with `parseIngestRequest`
  and commits it through `createIngestService`, the same validator and atomic
  writer `POST /transactions` uses. 16 batches, 30,010 commits, 30,010 events.
- `src/seed/ledger-meta.ts` — reads the committed totals and upserts the single
  `LedgerMeta` row (id `current`).
- `src/seed/main.ts` — `tsx` entrypoint wiring the Prisma writer, the pg-boss
  publisher, and the meta store.

Labels (`riskOutcome`, `riskType`, `outcomeSource`, `labelMaturedAt`) and the
risk-engine fields travel **in the event payload** for metrics only; they never
enter `PolicyContext` or the evaluator. Everything analytics-only — feature rows,
spend aggregates, velocity/duplicate counts, z-score, new-merchant and
country-mismatch flags, `OutcomeEvent`, `FeatureMeta`, policies, policy versions,
and metrics — is computed in memory or not at all, and is never written to
`db-ledger`.

### Fingerprint

The fingerprint is SHA-256 over

```json
{ "seed": 1337, "featureVersion": "features-v1", "rows": 30010, "totalAmountCents": 464058200, "first": "txn_011923", "last": "txn_026200" }
```

where `first`/`last` are the first and last transaction ids in occurred-time
order. The loader computes it from the **committed ledger** (`count`, `sum`,
and the first/last rows), compares it with the documented reference, and fails
with a non-zero exit code when they differ. The verified value is stored in
`LedgerMeta` with the seed, feature version, row count, and last occurrence time.

### Idempotency and failure behavior

- Re-running against an already-seeded ledger is safe: committed ids come back as
  row-level `rejected` duplicates, nothing is republished, and the fingerprint is
  unchanged. Reseeding from scratch is `POST /admin/reset`'s job: it truncates the
  ledger and purges the queue before calling this loader.
- A publish failure does not fail the seed or roll back a commit; the loss is
  counted (`eventsFailed`) and logged, matching the ingestion spec.
- An unreachable `db-ledger` or a fingerprint mismatch fails the run; an unset
  `QUEUE_DATABASE_URL` still commits the rows and warns.

### Output

```bash
LEDGER_DATABASE_URL='postgresql://…/spendlab?schema=public' \
QUEUE_DATABASE_URL='postgresql://…/spendlab_queue' \
  npm run db:seed:ledger
```

```json
{
  "seed": 1337,
  "featureVersion": "features-v1",
  "fingerprint": "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb",
  "fingerprintVerified": true,
  "transactions": 30010,
  "totalAmountCents": 464058200,
  "firstTransactionId": "txn_011923",
  "lastTransactionId": "txn_026200",
  "lastTransactionAt": "2025-11-30T23:56:00.000Z",
  "generatedTransactions": 30010,
  "employees": 107,
  "merchants": 207,
  "departments": 8,
  "categories": 9,
  "storyTransactions": 10,
  "supportTransactions": 8,
  "batches": 16,
  "accepted": 30010,
  "rejected": 0,
  "eventsPublished": 30010,
  "eventsFailed": 0
}
```

## `GET /master-data`

The read-only master-data listing the data screen's transaction builder selects
from (`manual-transaction`). It projects the rows intake validates against, so a
payload built from this list cannot raise `MASTER_DATA_CONFLICT`:

- `departments`: `{ id, name }`;
- `employees`: `{ id, name, departmentId, departmentName, seniority, country }` —
  the department is flattened because that is how the intake payload describes it;
- `merchants`: `{ id, name, category, country, approvedVendor }`.

Rows are ordered by name, then id. The projection selects those columns only: no
transaction row, seed metadata, or credential is returned, and the store exposes
no write method.

`200` after seeding:

```json
{
  "departments": [{ "id": "dep_engineering", "name": "Engineering" }],
  "employees": [
    {
      "id": "emp_001",
      "name": "Jordan Ellis",
      "departmentId": "dep_engineering",
      "departmentName": "Engineering",
      "seniority": "senior",
      "country": "US"
    }
  ],
  "merchants": [
    {
      "id": "mer_001",
      "name": "Northwind Software",
      "category": "software",
      "country": "US",
      "approvedVendor": false
    }
  ]
}
```

`503` with the stable envelope when `db-ledger` is unset or unreadable — an empty
listing is never reported for a store that could not be read:

```json
{
  "error": {
    "code": "STORE_UNAVAILABLE",
    "message": "ledger store unavailable: LEDGER_DATABASE_URL is not set"
  }
}
```

Notes:

- Only `GET` is registered; `POST`/`PUT`/`PATCH`/`DELETE` answer 404. There is no
  master-data write API in this build.
- Every request reads the live rows (`cache-control: no-store`): master data
  written by an ingest shows up on the next read.
- The web reaches it as `/ledger/master-data` through its `/ledger/*` rewrite.

## `GET /health`

Probes both stores and then reports what the ledger holds:

- `db-ledger` (`LEDGER_DATABASE_URL`): `SELECT 1`, then the seeded totals —
  transaction, employee, merchant, and department counts, total spend, and the
  `LedgerMeta` identity (seed, feature version, fingerprint, row count, seeded-at,
  last transaction time);
- `db-queue` (`QUEUE_DATABASE_URL`): `SELECT 1` against the pg-boss transport. A
  store that is not configured counts as **down**: the ledger cannot publish an
  event without it, so a green `200` with an unset queue URL would hide the
  failure this endpoint exists to surface.

`200` when both stores answer and the totals query succeeds:

```json
{
  "ok": true,
  "service": "ledger",
  "version": "0.1.0",
  "database": "up",
  "queue": "up",
  "dataset": {
    "transactions": 30010,
    "employees": 107,
    "merchants": 207,
    "departments": 8,
    "totalAmountCents": 464058200,
    "seed": 1337,
    "featureVersion": "features-v1",
    "fingerprint": "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb",
    "rowCount": 30010,
    "seededAt": "2025-12-01T09:15:00.000Z",
    "lastTransactionAt": "2025-11-30T23:56:00.000Z"
  },
  "stores": [
    { "name": "ledger", "envVar": "LEDGER_DATABASE_URL", "ok": true, "latencyMs": 3 },
    { "name": "queue", "envVar": "QUEUE_DATABASE_URL", "ok": true, "latencyMs": 2 }
  ]
}
```

`503` when either store is unset or unreachable, or when the totals query fails:

```json
{
  "ok": false,
  "service": "ledger",
  "version": "0.1.0",
  "database": "down",
  "queue": "down",
  "error": "ledger store unavailable: connect ECONNREFUSED 127.0.0.1:5433; queue store unavailable: QUEUE_DATABASE_URL is not set",
  "stores": [
    { "name": "ledger", "envVar": "LEDGER_DATABASE_URL", "ok": false, "latencyMs": 1, "error": "connect ECONNREFUSED 127.0.0.1:5433" },
    { "name": "queue", "envVar": "QUEUE_DATABASE_URL", "ok": false, "latencyMs": 0, "error": "QUEUE_DATABASE_URL is not set" }
  ]
}
```

Notes:

- Health is about reachability, not about the dataset being loaded: an empty,
  never-seeded ledger is a healthy `200` with zero counts and `null` seed fields.
- `dataset` is present only on a `200`; a failing check never half-reports totals.
- A missing store URL does not stop the process: the service boots, health reports
  that store as down, `POST /transactions` answers 503, and `POST /admin/reset`
  answers 500 until the store is reachable.

## `POST /admin/reset`

Internal service endpoint: puts the ledger back at the seeded baseline. It takes
no body, has no auth (the services are internal and the product surfaces are
unauthenticated in the sandbox), and touches **only** `db-ledger` and `db-queue`
— never the control store or the ClickHouse analytics store, which belong to
simopt.

What it does, in this order:

1. **Truncate** every ledger table in one statement, children first:
   `Transaction`, `Employee`, `Merchant`, `Department`, `LedgerMeta`. Listing all
   of them satisfies Postgres' foreign-key rule, so `CASCADE` is never used and
   the command cannot reach a table the ledger does not own.
2. **Purge** the `transaction-created` queue (pg-boss `deleteAllJobs`, which
   truncates the queue's table and zeroes its counters; the purged count is read
   first with `count(*)`). The queue then holds exactly what step 3 publishes.
3. **Reseed** through the deterministic seed loader in process: the same
   validator, atomic writer, and `TransactionCreated` v1 publisher that
   `POST /transactions` uses, so 30,010 rows and 30,010 events are produced with
   the documented fingerprint.
4. **Read back** the ledger totals and assert they match the loader's count and
   fingerprint.

`200` with the summary:

```json
{
  "ok": true,
  "dataset": {
    "seed": 1337,
    "featureVersion": "features-v1",
    "fingerprint": "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb",
    "transactions": 30010,
    "employees": 107,
    "merchants": 207,
    "departments": 8,
    "totalAmountCents": 464058200,
    "seededAt": "2025-12-01T09:15:00.000Z",
    "lastTransactionAt": "2025-11-30T23:56:00.000Z"
  },
  "events": { "purged": 30010, "published": 30010, "failed": 0 },
  "durationMs": 12434
}
```

`500` when a step fails:

```json
{ "ok": false, "error": "deterministic seed failed: ledger fingerprint 8f21…c0 does not match the reference 63ada325…d7fb" }
```

Decisions:

- **Idempotent.** Reset empties what it is about to rewrite, so a second call — or
  a call after a failed one — reproduces the same ledger, the same fingerprint,
  and the same 30,010 events. There is no cross-store rollback and no retry
  machinery; re-running the endpoint is the recovery path.
- **A failed publish fails the reset.** Intake accepts publish loss (fire and
  forget), but a reset that could not enqueue the reseeded stream has not restored
  the baseline, so `events.failed > 0` returns 500 instead of a green summary.
- **A truncate that did not empty the ledger fails the reset.** If the loader had
  to reject duplicates, the reset did not start from an empty ledger; that is a
  500 with the count, not a silent no-op.
- **Not a job.** Reset runs in the request and has no run id, progress, or cancel.
  The multi-service orchestration (pause the consumer, truncate analytics, clear
  control drafts, then reset the ledger and drain) belongs to simopt and
  `scripts/e2e.ts`; this endpoint only owns the ledger half.

## Tests

Unit tests need no database:

```bash
npx vitest run apps/ledger/src/admin apps/ledger/src/events apps/ledger/src/health apps/ledger/src/transactions apps/ledger/src/seed
```

They cover the event envelope, the publisher (lazy connect, queue options,
one job per row, chunking, insert/start failures, missing URL, close), the
service seam (commit order, request order, publish failure swallowed), the
route behavior, the intake validator, health (200 with totals, empty ledger,
503 per store, missing queue URL, failing totals query, both stores down), reset
(step order, summary, every failure path), the queue purger (lazy connect, queue
ensure, count before delete, reconnect after a failed start, idempotent close),
the reset route (200 and 500), the deterministic dataset (counts, total spend,
reference fingerprint, label/risk fields, contract-valid ingest rows), and the
seed loader (batching, fingerprint verification, idempotent re-run, accepted
publish loss, loud failure when the ledger does not hold the reference dataset).

The integration suite runs only when the test URLs point at disposable
databases: `LEDGER_TEST_DATABASE_URL` (migrated ledger schema) and, for the
publisher, seed, health, and reset cases, `QUEUE_TEST_DATABASE_URL` (empty
database; pg-boss migrates its own schema). All suites truncate tables between
cases, so never point them at the sandbox databases:

```bash
docker run -d --rm --name spendlab-ledger-test \
  -e POSTGRES_USER=verify -e POSTGRES_PASSWORD=verify -e POSTGRES_DB=ledger_verify \
  -p 127.0.0.1:55432:5432 --tmpfs /var/lib/postgresql/data postgres:16-alpine
docker run -d --rm --name spendlab-queue-test \
  -e POSTGRES_USER=verify -e POSTGRES_PASSWORD=verify -e POSTGRES_DB=queue_verify \
  -p 127.0.0.1:55433:5432 --tmpfs /var/lib/postgresql/data postgres:16-alpine

export LEDGER_TEST_DATABASE_URL='postgresql://verify:verify@127.0.0.1:55432/ledger_verify?schema=public'
export QUEUE_TEST_DATABASE_URL='postgresql://verify:verify@127.0.0.1:55433/queue_verify'
LEDGER_DATABASE_URL=$LEDGER_TEST_DATABASE_URL npm run db:migrate --workspace apps/ledger
npx vitest run apps/ledger/src/transactions

docker rm -f spendlab-ledger-test spendlab-queue-test
```

Both suites live in one file (`src/transactions/ingest.integration.test.ts`)
because they truncate the same ledger tables and vitest runs test files in
parallel. Without the variables the integration cases are reported as skipped
and the unit suites still run.

The intake cases cover a valid batch with master-data persistence, master-data
reuse across batches, duplicate-id rejection, a mixed accepted/rejected batch, a
malformed row that writes nothing, an empty batch, a master-data conflict, and
the commit-before-return service seam. The publisher cases cover one event per
committed transaction, the full payload (labels and risk-engine fields included),
one shared `publishedAt` and unique `eventId`s per request, a re-post that
publishes nothing, a mixed batch that publishes only the accepted row, an invalid
batch that publishes nothing, the queue row (`retryLimit 0`, no dead-letter),
a publish failure that keeps the committed rows and answers 201, and publication
through the `buildServer` wiring. The seed cases load the real dataset through the
real writer and publisher and assert 30,010 ledger rows, 107 employees, 207
merchants, 8 departments, 9 categories, $4,640,582.00, the reference fingerprint
in `LedgerMeta`, no analytics/policy tables, 30,010 queued v1 events, and an
identical rerun after a truncate. The health and reset cases run the real
`buildServer` wiring against both stores: health returns `200` with the committed
totals (and `null` seed metadata before a seed), `503` when the queue is
unreachable or unset, and `503` when the ledger is unreachable; a reset from a
seeded state returns `200` with 30,010 transactions, 107 employees, 207
merchants, 8 departments, $4,640,582.00, the reference fingerprint, 30,010
purged and 30,010 republished events, and a second reset reproduces the same
baseline with exactly one event per transaction.
