# Proposal

## Why

The policy name is fixed at seed time and is shown across the dashboard, policy list, simulator, and optimizer. An operator cannot rename it without reseeding the sandbox, even though the name is policy-level metadata rather than part of a versioned configuration.

## What Changes

- Add `PATCH /api/policies/:id` with `{ name }`: trim the name, require 1–80 characters, update the policy, and return 200 with the updated policy. Invalid names return 400; unknown policies return 404.
- Add an inline Rename control to the policy detail page; refresh the page after saving so the dashboard and policy list reflect the new name.
- The name stays policy-level: no version is created, activated, or modified, and the version history, configuration, hash, and metrics are untouched.
- No database schema change.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `policy-management`: the policy name becomes editable through the API and the policy detail screen.

## Impact

- `src/lib/policies.ts`: a `updatePolicyName` service with trimmed validation.
- `src/app/api/policies/[id]/route.ts`: a PATCH handler alongside the existing GET.
- `src/app/policies/[id]/page.tsx` and a small client rename control; the policy list and dashboard already read `policy.name`.
- Tests for the name validator/service path and the rendered control; README lifecycle copy if it names the policy.
