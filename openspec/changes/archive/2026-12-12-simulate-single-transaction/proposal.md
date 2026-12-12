# Proposal

## Why

The simulator can only replay stored feature rows. Operators cannot probe a hypothetical transaction — for example, a different amount, merchant, time, or spend history — without creating data. The evaluator is a pure function of policy context and configuration, so a complete ad-hoc evaluation can be exposed safely.

## What Changes

- Add `POST /api/evaluate` accepting `{ policyVersionId, context }`, where context contains every policy input used by the evaluator: transaction identity, occurrence time, amount and currency, employee/department attributes, merchant attributes, approved-vendor flag, spend aggregates, velocity and duplicate counts, z-score, new-merchant and country-mismatch flags. The endpoint returns the decision and its full check list.
- The hypothetical request SHALL NOT create a transaction or feature row; labels and risk-score fields SHALL NOT be accepted or read by the evaluator.
- Add a single-transaction builder under the Simulator screen: choose a policy version, fill the inputs, derive hour/day/weekend from the timestamp, evaluate, and display the action, reason, and checks. The result is not persisted and is lost on reload.
- Keep the existing `GET /api/evaluate?policyVersionId=&transactionId=` for stored rows.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `policy-evaluation`: add a hypothetical transaction evaluation endpoint.
- `policy-simulation`: add the single-transaction builder to the simulator.

## Impact

- `src/app/api/evaluate/route.ts`: a POST handler plus a zod context schema.
- `src/app/simulator/one/page.tsx` (or an equivalent sub-route) and a client form; link it from the simulator.
- Reuse the evaluator's `Decision`/`Evaluation` rendering; no database, schema, seed, or evaluation-semantics change.
- Tests for the context schema, the POST endpoint, the derived time fields, and the no-persistence behavior.
