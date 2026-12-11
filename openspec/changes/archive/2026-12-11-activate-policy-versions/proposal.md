# Proposal

## Why

Drafts are currently a dead end: the editor and optimizer create draft versions, but the seeded baseline is the only version that can be active, and the API explicitly forbids activation. The UI already references activation, the schema already models `status` and `Policy.activeVersionId`, and `StatusBadge` already styles `archived`. The missing verb is activation.

## What Changes

- **BREAKING** Replace the `policy-management` rule that forbids activation with an explicit version lifecycle: `draft` → `active` → `archived`, one active version per policy.
- Add `POST /api/policies/:id/activate` with `{ versionId }`. In one transaction it archives the current active version, activates the requested draft, and updates `Policy.activeVersionId`. The version's configuration, hash, note, and stored metrics never change.
- Add **Activate** actions with confirmation to the policy detail and version screens; show archived versions with the existing archived badge; the dashboard and simulator continue to use the active version.
- Update `docs/decisions.md` (row 20), the backlog, and any stale activation copy.
- Keep the seeded baseline active until the first activation; reset restores it. Archived versions are terminal in this build (no rollback/reactivation).

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `policy-management`: remove the no-activation requirement; add the version lifecycle, the activation endpoint and its validation, and the activation controls. Version configuration and hash remain immutable.

## Impact

- `src/lib/policies.ts`: activation service with a Prisma transaction and draft-only validation; stored metrics are reused.
- New route: `src/app/api/policies/[id]/activate/route.ts`.
- UI: policy detail and version pages plus a shared activation button; `StatusBadge` already supports archived.
- Tests: activation transition tests and an e2e step that accepts a draft, activates it, verifies the active pointer, and resets.
- Docs: decisions, backlog, README if the lifecycle is described there.
- No database schema change, seed change, approval workflow, auth, scheduling, or automatic activation from optimizer accept.
