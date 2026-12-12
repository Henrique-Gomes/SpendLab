# Ledger service

Fastify service that owns `db-ledger`: transaction intake, the deterministic seed
loader, the `TransactionCreated` v1 publisher, health, and reset.

> **Status: phase 3.2 transaction intake.** `GET /health` and `POST /transactions`
> exist, backed by the ledger Prisma schema (`prisma/ledger/schema.prisma`) and its
> initial migration. The deterministic seed loader (3.5), the `TransactionCreated`
> publisher (3.3), the queue probe and ledger totals (3.4), and `POST /admin/reset`
> (3.4) are still pending. No queue dependency is installed or imported yet.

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
checkout compiles and tests without a manual step. `tsconfig.build.json` keeps
the test files out of `dist/`.

## Environment

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `LEDGER_DATABASE_URL` | yes for a healthy service | — | `db-ledger` connection string (Compose: `db-ledger` on host port `5433`) |
| `PORT` | no | `4010` | HTTP port |
| `HOST` | no | `127.0.0.1` | Bind interface. Compose sets `0.0.0.0`; nothing publishes ports yet |

Store URLs are service-specific so one process never guesses which store a
shared `DATABASE_URL` meant. The queue gets its own `QUEUE_DATABASE_URL` on the
service that talks to it (task 3.3).

## Scripts

From the repository root:

```bash
npm run dev:ledger         # tsx watch src/server.ts
npm run build:ledger       # generate the Prisma client, tsc -> apps/ledger/dist
npm run start:ledger       # node dist/server.js
npm run db:generate:ledger # generate the ledger Prisma client
npm run db:migrate:ledger  # prisma migrate deploy against LEDGER_DATABASE_URL
```

Or from `apps/ledger`: `npm run dev`, `npm run build`, `npm run typecheck`,
`npm run start`, `npm run db:generate`, `npm run db:migrate`, and
`npm run db:migrate:dev` (creates a new migration). The root `db:generate` and
`db:migrate` still operate on the single-app root schema.

## `POST /transactions`

Batch transaction intake. The whole batch is validated first, then committed in
one database transaction, then (from task 3.3) published event by event. This is
the path the deterministic seed loader and the later tests use, so the shapes
below are the stable contract.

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

- `accepted` — rows inserted by this request (and, from task 3.3, the rows that get
  one event each).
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
- **No publisher here.** This task adds no pg-boss dependency, queue URL, or
  enqueue call. `IngestService.ingest` resolves only after commit and returns the
  committed rows in request order; task 3.3 publishes one `TransactionCreated` v1
  event per returned row, fire-and-forget, and a publish failure must not fail the
  request. The route depends on the `IngestService` interface, not Prisma.
- **Seed reuse.** Task 3.5 can call `parseIngestRequest`/`createIngestBatch` plus
  the ingest service in process for the 30,010 rows, or post batches over HTTP.
  Both paths use the same validator and atomic writer, so the seed cannot bypass
  intake.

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
that store as down, and `POST /transactions` answers 503 until the database is
reachable.

## Tests

Unit tests need no database:

```bash
npx vitest run apps/ledger/src/transactions
```

The integration test runs only when `LEDGER_TEST_DATABASE_URL` is set and points
at a disposable database with the ledger migration applied. It truncates the
ledger tables between cases, so never point it at the sandbox database:

```bash
docker run -d --rm --name spendlab-ledger-test \
  -e POSTGRES_USER=verify -e POSTGRES_PASSWORD=verify -e POSTGRES_DB=ledger_verify \
  -p 127.0.0.1:55432:5432 --tmpfs /var/lib/postgresql/data postgres:16-alpine

export LEDGER_TEST_DATABASE_URL='postgresql://verify:verify@127.0.0.1:55432/ledger_verify?schema=public'
LEDGER_DATABASE_URL=$LEDGER_TEST_DATABASE_URL npm run db:migrate --workspace apps/ledger
LEDGER_TEST_DATABASE_URL=$LEDGER_TEST_DATABASE_URL npx vitest run apps/ledger/src/transactions

docker rm -f spendlab-ledger-test
```

Without the variable, the eight integration cases are reported as skipped and the
unit suites (validation, routes, writer) still run. The integration suite covers a
valid batch with master-data persistence, master-data reuse across batches,
duplicate-id rejection, a mixed accepted/rejected batch, a malformed row that
writes nothing, an empty batch, a master-data conflict, and the commit-before-
return service seam.
