# Design

## Context

See `proposal.md` — Why. The compare page already loads `from` and `to` versions, parses their stored `Metrics`, and renders a structural diff table with before/after values. `src/lib/domain/metrics.ts` has a `metricsDelta` helper with review/bad-approval/allow/cost deltas; it does not yet include false-rejection or deny deltas.

## Goals / Non-Goals

**Goals:**

- Add an explicit, readable metrics-delta panel beside the existing columns.
- Handle zero, negative, positive, and missing metrics.

**Non-Goals:**

- No API or persistence change; the compare endpoint continues returning the two versions.
- No new metric computation or policy evaluation.

## Decisions

### Compute the panel on the compare page

Use the stored `Metrics` from `fromMetrics` and `toMetrics`; compute `to - from` for rates and cost. Extend `metricsDelta` or add a local helper for the five displayed metrics. Rate formatting uses percentage points; cost formatting uses the existing money formatter.

Alternatives: change the compare API to return deltas (unnecessary); compute in a client component (the page is already server-rendered).

### Show the baseline value in the delta label

The format `+2.1 pp vs baseline (57.9%)` makes the movement and the starting point readable without a second lookup. For cost: `+$1,200 (+0.6%) vs baseline ($212,072)`.

Alternatives: show only the delta (the user asked for the old value); show only the two columns (current behavior).

## Risks / Trade-offs

- **Metric mismatch** → the `from` version is the baseline, matching the structural diff direction.
- **Null metrics** → render a "no metrics" state for that version instead of zero deltas.
- **Rounding** → percentage points use one decimal; cost uses the existing money formatter.

## Migration Plan

1. Add the delta formatter/helper and tests.
2. Add the panel to the compare page; verify positive, negative, zero, and missing cases.
3. Run `npm run verify`; no schema or API change.
