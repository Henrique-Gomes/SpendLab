# Design

## Context

See `proposal.md` — Why. The schema already models `PolicyVersion.status` and a unique `Policy.activeVersionId`; `StatusBadge` already styles `archived`. The current `policy-management` spec forbids activation, so the change removes that requirement and replaces it with the lifecycle. No database migration is needed.

## Goals / Non-Goals

**Goals:**

- Make activation explicit and transactional: one active version, previous active archived.
- Expose activation on the policy detail and version screens with a confirmation.
- Keep version configuration and hash immutable; reuse the version's stored metrics.
- Update the specification, decisions, and backlog so activation is a supported feature.

**Non-Goals:**

- No approval workflow, roles, auth, scheduling, or audit table.
- No rollback/reactivation of archived versions.
- No automatic activation from the optimizer or editor.
- No metric recomputation on activation and no schema change.

## Decisions

### Replace the no-activation requirement instead of bending it

The old requirement says the API SHALL NOT provide an activation endpoint and has a "No activation path" scenario. A MODIFIED block would have to preserve that scenario name and contradict it. The delta REMOVES the requirement and ADDS the lifecycle requirements, which is the honest way to change the contract.

Alternatives: keep "New versions are drafts" and add an exception (two contradictory rules); modify it and keep a misleading "No activation path" scenario (archive validation rejects dropped scenario names).

### Lifecycle: draft → active → archived, archived terminal

A policy has at most one active version. New versions are drafts; the seeded baseline is active. Activation makes a draft active and the previous active archived. Archived is terminal in this build.

Alternatives: allow reactivating archived versions as a rollback (defer to a separate change); allow multiple active versions (breaks the active pointer).

### Transactional transition

The service loads the policy and version, validates ownership and draft status, and then runs one `prisma.$transaction`: archive the current active version, set the requested version active, update `Policy.activeVersionId`. The transaction returns the policy with its active version and versions. Already-active requests return 200 without writes.

Alternatives: sequential writes without a transaction (a window with no active version or two actives); updating the pointer first (same problem); raw SQL (unnecessary).

### Stored metrics, not recomputation

Activation changes status and the pointer only. The version's configuration, hash, note, and stored metrics are unchanged, which preserves the immutable-version contract and keeps activation cheap. If the dataset changed after the draft was created, create a new version to refresh the metrics.

Alternatives: recompute metrics on activation (mutates the version, costs a full replay, and weakens the immutable rule).

### API shape

`POST /api/policies/:id/activate` with `{ versionId }` returns 200 with the updated policy. Unknown policy/version → 404; not a draft or a version from another policy → 400; unexpected failure → 500. The existing error envelope and 400/404/500 conventions are reused; no new status code.

Alternatives: a nested `/versions/:versionId/activate` path (also valid; the policy-scoped route reads better in the UI); PATCH on the policy (less explicit).

### UI controls

Add a shared client `ActivateButton` that asks for confirmation, posts the version id, and calls `router.refresh()`. Show it on the policy detail versions table and the version page when the version is a draft. The active version shows no action; archived versions use the existing `StatusBadge`. The dashboard and simulator keep using `activeVersionId`; the next load/refresh reflects the change.

Alternatives: a server action (the repo has none and its mutations are client fetches); an inline form without confirmation (too easy to change the live policy accidentally).

### Sandbox scope

The app has no auth or approval workflow. Activation is one-click with a confirmation and is unauthenticated. The spec records this sandbox behavior; a production build would require roles/approval and is out of scope.

Alternatives: add auth/approval now (large, unrelated); leave activation unimplemented (the current dead end).

## Risks / Trade-offs

- **Activation changes the demo baseline** → reset restores the seeded baseline; the change notes this.
- **No approval/audit** → acceptable for the sandbox; documented as a non-goal.
- **Stale metrics** → activation reuses the draft's stored metrics; create a new version if the dataset changed.
- **Concurrent activations** → the transaction serializes the writes; the unique active pointer prevents two active versions.
- **Archived is terminal** → users cannot roll back; a separate change can add reactivation if needed.
- **UI freshness** → pages are force-dynamic; `router.refresh()` updates the policy screens after activation.

## Migration Plan

1. Add the activation service and route; validate ownership, draft status, and idempotency.
2. Add the shared Activate button to the policy detail and version pages.
3. Update the spec, decisions, backlog, and any stale activation copy.
4. Extend the e2e: accept a draft, activate it, verify the active pointer, simulate, reset.
5. No database migration; rollback is a code revert and a reset.

## Open Questions

None. The change assumes archived is terminal and activation is one-click in the sandbox; both are recorded as non-goals and can be revisited separately.
