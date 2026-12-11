# Tasks

## 1. Activation service and API

- [x] 1.1 Add policy status constants and a pure activation guard (draft-only, same-policy, already-active) under `src/lib/domain`; verify unit tests cover draft, active, archived, and cross-policy cases.
- [x] 1.2 Add `activatePolicyVersion` to `src/lib/policies.ts`: validate the guard, then run one Prisma transaction that archives the current active version, activates the requested draft, and updates `Policy.activeVersionId`; reuse the stored metrics and return the updated policy. Verify with the guard tests and `npx tsc --noEmit`.
- [x] 1.3 Add `POST /api/policies/[id]/activate` with a zod `versionId` body and the stable error envelope (404 unknown policy/version, 400 not a draft or wrong policy, 200 idempotent active, 500 unexpected); verify with typecheck and a request against the running app.
- [x] 1.4 Add API tests or route-level checks for the 404/400/200 cases; if the repo has no route test harness, document the e2e coverage in task 4.2.

## 2. Activation UI

- [x] 2.1 Add a shared client `ActivateButton` that confirms, posts `{ versionId }`, shows an error, and calls `router.refresh()`; verify with `npx tsc --noEmit` and the build.
- [x] 2.2 Add the Activate action to the policy detail versions table for draft versions only; verify drafts show the action and active/archived versions do not.
- [x] 2.3 Add the Activate action to the version editor page for drafts; verify the active version shows no action and archived versions use the existing archived badge.
- [x] 2.4 Verify the dashboard and simulator use the newly active version after refresh, including the active policy name, version, and metrics.

## 3. Documentation

- [x] 3.1 Update `docs/decisions.md` row 20, the no-activation backlog entry, and any README lifecycle copy to describe activation; verify the documents match the new spec.
- [x] 3.2 Record the sandbox limitation (one-click, unauthenticated, no approval) and the deferred approval/RBAC workflow in the backlog; verify the wording.

## 4. Verification

- [x] 4.1 Run `npm run verify`; verify lint, unit tests, and the production build pass.
- [x] 4.2 Extend `scripts/e2e.ts`: accept the optimizer candidate as a draft, activate it, assert `/api/policies` reports it as active, simulate the active policy, and reset; verify the golden path passes.
- [x] 4.3 Verify reset restores the seeded baseline as active and discards the activated draft.
- [x] 4.4 Run `openspec validate --all`; verify the change and the existing specs pass.

## Workflow follow-up

- Archive this change with `openspec-archive-change` after review and a green verification run.
