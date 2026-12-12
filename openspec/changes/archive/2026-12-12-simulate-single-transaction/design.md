# Design

## Context

See `proposal.md` — Why. `evaluatePolicy` is pure and takes a `PolicyContext`; `GET /api/evaluate` resolves a stored feature row and delegates to it. The context type is already defined in `src/lib/domain/evaluator.ts`; the evaluator ignores outcome labels and the risk score. The simulator currently only replays stored rows.

## Goals / Non-Goals

**Goals:**

- Evaluate a complete ad-hoc policy context with no persistence.
- Expose a builder that covers every policy input and derives time fields.
- Reuse the existing decision/check rendering.

**Non-Goals:**

- No new evaluation rules or policy fields.
- No stored hypothetical transactions, labels, or risk-score input.
- No dataset mutation or simulation history.

## Decisions

### POST the context to the existing evaluate route

`POST /api/evaluate` validates `{ policyVersionId, context }` with a zod schema mirroring `PolicyContext`, loads the version config, and calls `evaluatePolicy`. It returns `{ decision, policyVersion }`; the GET route for stored transactions remains. Invalid context → 400; unknown version → 404.

Alternatives: a new `/api/evaluate/hypothetical` path (more surface); a query string (too many fields); persisting a temporary row (violates statelessness).

### Derive time fields in the builder

The operator chooses `occurredAt`; the form derives `hourOfDay`, `dayOfWeek`, and `isWeekend` in UTC and sends the complete context. Spend aggregates, counts, z-score, and flags are explicit inputs with sensible defaults.

Alternatives: expose raw hour/day fields (duplicate state); compute features from a dataset (not hypothetical).

### Stateless builder page

Add a sub-route under the simulator with a client form and an inline decision/check result. A link is shown in the simulator; no navigation area is added to the shell. The result lives only in component state.

Alternatives: a drawer inside the existing simulator (cramped); a new top-level area (navigation churn).

## Risks / Trade-offs

- **Field completeness** → the zod schema mirrors `PolicyContext`; tests assert every field.
- **Derived time mismatch** → UTC derivation is shared with the form and documented.
- **Duplicate UI** → reuse the existing decision/check presentation components where possible.
- **Label leakage** → the payload schema does not include labels or risk score; the evaluator remains label-blind.

## Migration Plan

1. Add the context schema and POST handler; test valid, invalid, unknown, and no-persistence paths.
2. Add the builder page and simulator link; verify derived time and the result view.
3. Add an e2e POST check; run `npm run verify`.
4. No database or schema change.
