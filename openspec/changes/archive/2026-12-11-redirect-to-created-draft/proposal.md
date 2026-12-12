# Proposal

## Why

Accepting an optimizer candidate creates a new draft version, but the screen then opens the policy overview. The operator has to find the new draft in the version history, which breaks the accept → inspect → simulate flow.

## What Changes

- After a successful accept, read the created version from the POST response and navigate to `/policies/:id/v/:version` instead of the policy overview.
- Keep the operator on the optimizer screen with the error message when the draft cannot be created; do not navigate.
- Add a scenario to the optimizer capability; no API, schema, or activation change.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `policy-optimization`: accepting a candidate opens the created draft version page.

## Impact

- `src/components/optimizer-client.tsx`: the accept handler uses the returned `version.version` for the redirect.
- Tests/build: typecheck and the production build; the API e2e can still verify draft creation.
- No API, database, or spec change beyond the optimizer UI behavior.
