# Design

## Context

See `proposal.md` — Why. The accept handler in `src/components/optimizer-client.tsx` posts the candidate config to `/api/policies/:id/versions`, then calls `router.push(`/policies/${selectedVersion.policyId}`)`. The POST response already contains the created version (`{ version: { version, ... } }`), so the target page is available without an extra request.

## Goals / Non-Goals

**Goals:**

- Land the operator on the created draft page after accept.
- Preserve the error path and the existing draft creation contract.

**Non-Goals:**

- No change to the accept API, activation, or the policy editor.
- No change to the optimizer result or candidate.

## Decisions

### Use the created version from the accept response

Capture `const created = await postJson<{ version: { version: number } }>(...)` and push `/policies/${policyId}/v/${created.version.version}`. The policy id comes from the selected version; the version number comes from the response.

Alternatives: push the policy page and rely on the operator to locate the draft (current, rejected); an extra GET to find the latest draft (unnecessary); a toast with a link (less direct).

### Keep the error path unchanged

If the POST fails, set the existing error state and do not navigate. The operator can retry or return to the policy page.

## Risks / Trade-offs

- **Unknown version number** → the response is the source of truth; no assumption about the next number.
- **Stale policy page** → `router.refresh()` after navigation keeps the policy screens current.
- **Redirect vs. refresh** → the version page is dynamic and reads the new version after the POST commits.

## Migration Plan

1. Change the accept handler and its response type; typecheck.
2. Verify the redirect and error paths with the running app.
3. Run `npm run verify`; no schema or API change.
