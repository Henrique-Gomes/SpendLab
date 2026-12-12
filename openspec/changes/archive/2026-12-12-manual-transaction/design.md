# Design

## Context

The ledger owns transactions and master data and exposes `POST /transactions` (batch ingest, commit-then-publish) plus health and reset. The web is UI-only and proxies `/ledger/*` to the ledger; the data screen already shows the pipeline (ledger counts, feature rows, watermark, lag, reset). The simulator/evaluator take an explicit policy version and are not part of the intake path. The seeded master data lives in `db-ledger`, but there is no read endpoint and no transaction form.

## Goals / Non-Goals

**Goals:**

- Let an operator submit one real transaction without reseeding.
- Reuse the existing ledger intake, queue, consumer, and ClickHouse path.
- Let the operator choose a seeded employee/merchant and see accepted/pipeline state.
- Keep the transaction unlabeled unless the payload says otherwise.

**Non-Goals:**

- No policy evaluation at transaction creation.
- No master-data editing/creation UI; the form selects seeded records.
- No batch/CSV builder, queue retry, outbox, or DLQ.
- No database schema change; the ledger already has the tables.

## Decisions

### Read-only master-data endpoint on the ledger

Add `GET /master-data` to the ledger, returning departments, employees, and merchants with the fields needed by the transaction payload. The web fetches it through the existing `/ledger/*` rewrite. It is a read-only projection of `db-ledger`; it does not touch the seed, intake, or queue.

Alternatives: hard-code seeded employees/merchants in the web (drifts from the seed); add a new write/master-data API (out of scope); create new master data from the form (clutters the ledger and invites conflicts).

### One transaction through the existing intake

The form builds one item in the existing `{ transactions: [...] }` payload, chooses the employee/merchant from the master-data read, generates an id, and posts to `/ledger/transactions`. The ledger keeps its validation, master-data conflict checks, commit-then-publish, and fire-and-forget behavior. No new write endpoint or schema.

Alternatives: a simopt proxy endpoint (duplicates the ledger's ownership); a direct DB write from the web (reintroduces Prisma/ownership violations); a special test-only queue publisher (bypasses intake).

### Feedback separates accepted from consumed

The form shows the ledger's 201 accepted/rejected response immediately. The data screen's pipeline panel shows the queue/consumer result: ledger totals, feature rows, and lag. The transaction may be accepted before the row exists; the UI must not claim the row exists until ingestion catches up. The form links to the pipeline and refresh; no polling API or run record.

Alternatives: have the form poll until the feature row appears (adds a polling contract); call the drain synchronously from the form (couples UI to an admin operation); hide the distinction (misleading).

### Labels and dates

The form leaves label fields at the ledger defaults (`unknown`/`none`/`pending`) and does not invent an outcome. The occurrence time is operator-selected; the form shows it, and the operator can choose a date inside the demo window if they want the transaction in the simulator's default range. The manual row is not counted as clean/bad and may lower label coverage; this is expected and visible. Reset removes it.

Alternatives: fabricate a label from the amount/policy (leaks policy into ingestion); force a fixed date (less useful for queue testing); mark every manual row as clean (breaks coverage semantics).

## Risks / Trade-offs

- **Consumer timing** → the form shows accepted and points at the pipeline; no false claim of immediate feature-row visibility.
- **Master-data mismatch** → the selection comes from the ledger list, so the payload matches; the intake still rejects conflicts.
- **Simulation range** → a manual transaction outside the selected date range is ingested but not replayed; the form shows the occurrence time and the pipeline.
- **Label coverage** → an unlabeled manual row is unknown and excluded from label metrics; this is documented rather than silently labeled.
- **Data cleanup** → reset removes the manual row; no separate delete endpoint is added.

## Migration Plan

1. Add the ledger master-data read route and tests; verify the web proxy.
2. Add the data-screen form (employee/merchant selects, amount/currency/date/description/story, generated id) and the accepted/pipeline feedback; test error and success paths.
3. Extend the e2e/API checks: submit one transaction, assert the ledger accepted and the analytics count/lag behavior, then reset. Update docs.
4. Run lint/typecheck/tests/build and the golden path; no schema migration.
