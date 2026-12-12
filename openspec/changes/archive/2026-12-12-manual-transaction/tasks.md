# Tasks

## 1. Ledger master data

- [x] 1.1 Add read-only `GET /master-data` to the ledger, returning departments, employees, and merchants with the transaction-builder fields; map database failures to 503 and expose no secrets.
- [x] 1.2 Add route/store tests for the seeded listing, read-only behavior, and database failure; verify the web `/ledger/master-data` proxy.

## 2. Data-screen transaction builder

- [x] 2.1 Add the transaction form to the data screen: employee/merchant selection from master data, amount/currency/occurrence time/description/story, generated transaction id, and a single-item payload to `/ledger/transactions`.
- [x] 2.2 Show the accepted/rejected response, validation errors, and a link/pipeline state for ledger counts, feature rows, and lag; state that accepted is queued and the row appears after ingestion.
- [x] 2.3 Add render/helper tests for payload construction, invalid input, accepted, and error states; do not evaluate a policy in the builder.

## 3. E2E, docs, and verification

- [x] 3.1 Add an e2e/API step that creates one manual transaction, asserts the ledger accepted and the event is consumed (or lag is visible before consumption), then resets and confirms the manual row is gone.
- [x] 3.2 Update the README/data docs for the builder, master-data read, unlabeled-row behavior, and reset cleanup.
- [x] 3.3 Run `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`, `openspec validate --all`, and the golden path; rebuild simopt/ledger/web if needed and verify the live data screen.

## Workflow follow-up

- Archive this change with `openspec-archive-change` after review and a green verification run.
