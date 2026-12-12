# Proposal

## Why

The compare screen shows the two metric columns and the structural diff, but not the movement between them. Operators have to subtract the numbers themselves to see how a version changes review, bad-approval, false-rejection, deny, or cost outcomes.

## What Changes

- Add a metrics-delta panel to the compare screen. For review rate, bad-approval rate, false-rejection rate, and deny rate, show the `from` (baseline) value, the `to` value, and a delta such as `+2.1 pp vs baseline (57.9%)`.
- For review cost, show the baseline cost, the new cost, and the absolute and relative delta.
- The baseline is the `from` version; the comparison remains read-only and uses the stored metrics. No API, schema, or evaluation change.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `policy-management`: the compare screen reports metric deltas against the baseline version.

## Impact

- `src/app/policies/[id]/compare/page.tsx`: a delta panel using the `from`/`to` stored metrics.
- `src/lib/domain/metrics.ts` or a small formatting helper for percentage-point and cost deltas.
- Tests for the formatter (positive, negative, zero, null metrics); build/typecheck; no database or API change.
