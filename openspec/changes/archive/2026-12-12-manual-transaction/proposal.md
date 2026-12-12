# Proposal

## Why

The deterministic seed is currently the only transaction producer. The ledger's `POST /transactions` is internal and the UI has no builder, so there is no convenient way to send a specific transaction and observe the ledger → pg-boss → consumer → ClickHouse path. The user wants a way to make a transaction and test the queue.

## What Changes

- Add a read-only `GET /master-data` to the ledger, returning the seeded departments, employees, and merchants with the fields the transaction builder needs. Keep the existing transaction intake and event contract unchanged.
- Add a manual transaction builder to the data screen. It selects a seeded employee and merchant from the master-data read, accepts amount/currency/occurrence time/description/story, generates a transaction id, and submits exactly one transaction through the existing ledger `POST /transactions` path via the web `/ledger/*` proxy.
- Show the accepted/rejected response and the pipeline state (ledger count, feature rows, lag). The transaction becomes a ClickHouse feature row after the consumer processes its event. It is not policy-evaluated at creation; it is available to later simulation/evaluation with an explicit policy version.
- Default the manual transaction's labels to `unknown`/`pending` unless the intake payload supplies them; it must not be treated as clean or bad. Reset removes the manual transaction and its analytics row.
- No database schema, policy, evaluator, optimizer, or queue-retry change. The form persists nothing in the web; the ledger owns the transaction.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `ledger-ingestion`: add a read-only master-data listing for the transaction builder; intake and publication semantics are unchanged.
- `dashboard`: the data screen exposes the manual transaction builder and reports its ingestion state.
- `spend-dataset`: a manual transaction uses the same live ingest path, produces one feature row, enters counts/simulations, and is removed by reset.

## Impact

- Ledger: `GET /master-data` route read from `db-ledger`.
- Web: a client transaction form on the data screen; `/ledger/master-data` and `/ledger/transactions` through the existing rewrites.
- Tests and e2e: create one transaction, verify the accepted response and the event/feature-row pipeline, then reset. No schema or migration.

## Non-Goals

- No policy decision at intake; no automatic evaluation.
- No general master-data editing UI; the form selects seeded employees/merchants.
- No queue retry, outbox, or DLQ; the existing fire-and-forget/loss semantics remain.
- No batch builder or CSV import; one transaction per submission.
