# Design

## Context

See `proposal.md` — Why. `Policy.name` is a policy-level field; `PolicyVersion` holds immutable configurations. The existing `GET /api/policies/:id` returns `{ policy }`, and the policy detail page renders `policy.name`. There is no update route and no name validator today.

## Goals / Non-Goals

**Goals:**

- Add a narrow update endpoint and an inline rename control.
- Keep the name out of the versioned configuration and history.

**Non-Goals:**

- No rename of versions, no activation, no schema migration.
- No auth or approval workflow; the sandbox remains unauthenticated.
- No uniqueness requirement (the sandbox has one policy).

## Decisions

### Add PATCH to the existing policy route

Use `PATCH /api/policies/:id` with `{ name }`. A zod schema trims the input and enforces 1–80 characters; the service updates only `Policy.name` through Prisma and returns the policy with its active version and versions. Unknown policy → 404; invalid name → 400; unexpected failure → 500.

Alternatives: a new `/rename` route (more surface for one field); a versioned rename (the name is not policy configuration and should not create drafts).

### Inline control on the policy detail page

A small client component shows the current name with an Edit action, a validated input, Cancel/Save, and an error state. Saving calls PATCH and `router.refresh()`; the policy list and dashboard already render `policy.name`, so they update on their next load. The component is scoped to the policy detail page; no global state.

Alternatives: a separate settings page (overkill); a browser prompt (no validation or error surface).

## Risks / Trade-offs

- **Name collision** → not enforced because the sandbox has a single policy; a future multi-policy change can add a unique constraint.
- **Stale page** → `router.refresh()` and the existing force-dynamic pages reload the name.
- **Validation drift** → the same zod schema is used by the API; the UI mirrors the 1–80 rule.

## Migration Plan

1. Add the service and PATCH handler with the validator and tests.
2. Add the inline rename control; verify the detail, list, and dashboard.
3. Run `npm run verify`; add a rename step to e2e if the API contract is exercised there.
4. No schema change; rollback is a code revert.
